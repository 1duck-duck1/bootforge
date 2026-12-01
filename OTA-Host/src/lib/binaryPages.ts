// 二进制文件分页缓存。
//
// 文件不整份载入前端：按 8 KB 分页向后端取 base64，命中后缓存在内存里，
// 超过上限按 LRU 淘汰。HexView 直接同步读取，页面到达时由 store 触发重绘。

import { readBinaryRange } from "@/lib/tauri";

export const BINARY_PAGE_SIZE = 8192;
const MAX_CACHED_PAGES = 96;

function decodeBase64(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export class BinaryPageCache {
  private path: string | null = null;
  private pages = new Map<number, Uint8Array>();
  private order: number[] = [];
  private pending = new Map<number, Promise<void>>();
  private generation = 0;

  reset(path: string | null) {
    this.path = path;
    this.pages.clear();
    this.order = [];
    this.pending.clear();
    this.generation += 1;
  }

  /** 同步读取一个字节；页面尚未加载时返回 undefined。 */
  read(offset: number): number | undefined {
    const page = this.pages.get(Math.floor(offset / BINARY_PAGE_SIZE));
    if (!page) return undefined;
    const index = offset % BINARY_PAGE_SIZE;
    return index < page.length ? page[index] : undefined;
  }

  async ensureRange(
    path: string,
    start: number,
    end: number,
    onPage: () => void,
    onError: (message: string) => void
  ): Promise<void> {
    if (this.path !== path) {
      this.reset(path);
    }
    if (end <= start) return;

    const first = Math.floor(start / BINARY_PAGE_SIZE);
    const last = Math.floor((end - 1) / BINARY_PAGE_SIZE);
    const jobs: Promise<void>[] = [];

    for (let page = first; page <= last; page += 1) {
      if (this.pages.has(page)) {
        this.touch(page);
        continue;
      }
      let job = this.pending.get(page);
      if (!job) {
        const generation = this.generation;
        job = readBinaryRange(path, page * BINARY_PAGE_SIZE, BINARY_PAGE_SIZE)
          .then((base64) => {
            if (generation !== this.generation) return;
            this.store(page, decodeBase64(base64));
            onPage();
          })
          .catch((error: unknown) => {
            if (generation === this.generation) {
              onError(String(error));
            }
          })
          .finally(() => {
            if (generation === this.generation) {
              this.pending.delete(page);
            }
          });
        this.pending.set(page, job);
      }
      jobs.push(job);
    }

    await Promise.all(jobs);
  }

  private touch(page: number) {
    const index = this.order.indexOf(page);
    if (index >= 0) this.order.splice(index, 1);
    this.order.push(page);
  }

  private store(page: number, data: Uint8Array) {
    this.pages.set(page, data);
    this.touch(page);
    while (this.order.length > MAX_CACHED_PAGES) {
      const evicted = this.order.shift();
      if (evicted === undefined || evicted === page) continue;
      this.pages.delete(evicted);
    }
  }
}

export const binaryPages = new BinaryPageCache();
