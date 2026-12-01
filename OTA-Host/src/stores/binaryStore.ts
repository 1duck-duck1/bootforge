import { create } from "zustand";
import {
  inspectImage,
  openBinaryFile,
  saveBinaryFile,
  searchBinaryFile,
  type BinaryInfo,
  type BytePatch,
  type ImageInfo,
} from "@/lib/tauri";
import { binaryPages } from "@/lib/binaryPages";
import {
  asciiToHex,
  buildRegions,
  normalizeHexPattern,
  type StructureRegion,
} from "@/lib/binaryStructure";
import { useLogStore } from "@/stores/logStore";

export type SearchMode = "hex" | "ascii";

export interface BinarySearchState {
  pattern: string;
  mode: SearchMode;
  results: number[];
  index: number;
  running: boolean;
  error: string | null;
}

interface BinaryStore {
  path: string | null;
  info: BinaryInfo | null;
  imageInfo: ImageInfo | null;
  regions: StructureRegion[];
  loading: boolean;
  saving: boolean;
  error: string | null;
  /** 页面加载 / 编辑后自增，驱动 HexView 重绘 */
  version: number;
  caret: number;
  /** 每次定位请求自增（含重复点击同一位置），驱动十六进制视图重新滚动 */
  caretSeq: number;
  edits: Map<number, number>;
  editCount: number;
  search: BinarySearchState;
  open: (path: string) => Promise<void>;
  close: () => void;
  setCaret: (offset: number) => void;
  patchByte: (offset: number, value: number) => void;
  revertByte: (offset: number) => void;
  revertAll: () => void;
  loadRange: (start: number, end: number) => void;
  save: (output: string | null) => Promise<boolean>;
  runSearch: (pattern: string, mode: SearchMode) => Promise<void>;
  stepSearch: (direction: 1 | -1) => void;
}

function emptySearch(): BinarySearchState {
  return {
    pattern: "",
    mode: "hex",
    results: [],
    index: -1,
    running: false,
    error: null,
  };
}

function bytesToBase64(bytes: number[]): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte & 0xff);
  }
  return btoa(binary);
}

/** 把零散的单字节编辑合并成连续补丁块，减少一次保存的补丁数量。 */
function buildPatches(edits: Map<number, number>): BytePatch[] {
  if (edits.size === 0) return [];
  const offsets = [...edits.keys()].sort((a, b) => a - b);
  const patches: BytePatch[] = [];
  let runStart = offsets[0];
  let previous = offsets[0] - 2;
  let run: number[] = [];

  for (const offset of offsets) {
    if (run.length > 0 && offset !== previous + 1) {
      patches.push({ offset: runStart, data: bytesToBase64(run) });
      run = [];
      runStart = offset;
    }
    run.push(edits.get(offset) ?? 0);
    previous = offset;
  }
  if (run.length > 0) {
    patches.push({ offset: runStart, data: bytesToBase64(run) });
  }
  return patches;
}

export const useBinaryStore = create<BinaryStore>((set, get) => ({
  path: null,
  info: null,
  imageInfo: null,
  regions: [],
  loading: false,
  saving: false,
  error: null,
  version: 0,
  caret: 0,
  caretSeq: 0,
  edits: new Map(),
  editCount: 0,
  search: emptySearch(),

  open: async (path) => {
    set({ loading: true, error: null });
    try {
      const info = await openBinaryFile(path);
      binaryPages.reset(info.path);

      // MCUboot 结构解析失败（非镜像文件）不应阻止普通十六进制查看。
      let imageInfo: ImageInfo | null = null;
      try {
        imageInfo = await inspectImage(info.path);
      } catch {
        imageInfo = null;
      }

      set({
        path: info.path,
        info,
        imageInfo,
        regions: buildRegions(info, imageInfo),
        loading: false,
        saving: false,
        error: null,
        version: 0,
        caret: 0,
        edits: new Map(),
        editCount: 0,
        search: emptySearch(),
      });
      useLogStore
        .getState()
        .addLog("info", `打开二进制文件 ${info.path}（${info.size} 字节）`);
    } catch (error) {
      set({ loading: false, error: String(error) });
      useLogStore.getState().addLog("error", `打开二进制文件失败：${String(error)}`);
    }
  },

  close: () => {
    const previousPath = get().path;
    binaryPages.reset(null);
    set({
      path: null,
      info: null,
      imageInfo: null,
      regions: [],
      loading: false,
      saving: false,
      error: null,
      version: 0,
      caret: 0,
      edits: new Map(),
      editCount: 0,
      search: emptySearch(),
    });
    if (previousPath) {
      useLogStore.getState().addLog("info", `已关闭二进制文件 ${previousPath}`);
    }
  },

  setCaret: (offset) => {
    const size = get().info?.size ?? 0;
    if (size === 0) return;
    const clamped = Math.max(0, Math.min(offset, size - 1));
    // 即使偏移未变也自增序号：重复点击同一结构时也能重新滚回可见区域。
    set((state) => ({ caret: clamped, caretSeq: state.caretSeq + 1 }));
  },

  patchByte: (offset, value) => {
    const { info, edits } = get();
    if (!info || offset < 0 || offset >= info.size) return;
    const next = new Map(edits);
    next.set(offset, value & 0xff);
    set({ edits: next, editCount: next.size, version: get().version + 1 });
  },

  revertByte: (offset) => {
    const { edits } = get();
    if (!edits.has(offset)) return;
    const next = new Map(edits);
    next.delete(offset);
    set({ edits: next, editCount: next.size, version: get().version + 1 });
  },

  revertAll: () => {
    if (get().editCount === 0) return;
    set({ edits: new Map(), editCount: 0, version: get().version + 1 });
    useLogStore.getState().addLog("info", "已丢弃全部未保存修改");
  },

  loadRange: (start, end) => {
    const { path, info } = get();
    if (!path || !info || info.size === 0) return;
    const from = Math.max(0, Math.min(start, info.size));
    const to = Math.min(Math.max(end, from + 1), info.size);
    void binaryPages.ensureRange(
      path,
      from,
      to,
      () => set((state) => ({ version: state.version + 1 })),
      (message) => set({ error: message })
    );
  },

  save: async (output) => {
    const { path, info, edits } = get();
    if (!path || !info) return false;
    const target = output ?? path;
    set({ saving: true, error: null });
    try {
      const patches = buildPatches(edits);
      await saveBinaryFile(path, patches, target, true);
      useLogStore
        .getState()
        .addLog(
          "success",
          `已保存 ${target}（${patches.length} 个补丁块${patches.length > 0 ? "，原文件已生成 .bak 备份" : ""}）`
        );
      await get().open(target);
      return true;
    } catch (error) {
      set({ saving: false, error: String(error) });
      useLogStore.getState().addLog("error", `保存失败：${String(error)}`);
      return false;
    }
  },

  runSearch: async (pattern, mode) => {
    const { path } = get();
    const text = pattern.trim();
    if (!path || !text) return;

    const hex = mode === "hex" ? normalizeHexPattern(text) : asciiToHex(text);
    if (!hex) {
      set((state) => ({
        search: {
          ...state.search,
          pattern: text,
          mode,
          results: [],
          index: -1,
          error: "HEX 模式只接受十六进制字符，且字节数需为偶数",
        },
      }));
      return;
    }

    set((state) => ({
      search: { ...state.search, pattern: text, mode, running: true, error: null },
    }));
    try {
      const results = await searchBinaryFile(path, hex, 0, 500);
      set((state) => ({
        search: {
          ...state.search,
          running: false,
          results,
          index: results.length > 0 ? 0 : -1,
          error: null,
        },
      }));
      if (results.length > 0) {
        get().setCaret(results[0]);
      }
    } catch (error) {
      set((state) => ({
        search: {
          ...state.search,
          running: false,
          results: [],
          index: -1,
          error: String(error),
        },
      }));
    }
  },

  stepSearch: (direction) => {
    const { search } = get();
    if (search.results.length === 0) return;
    const next =
      (search.index + direction + search.results.length) % search.results.length;
    set((state) => ({ search: { ...state.search, index: next } }));
    get().setCaret(search.results[next]);
  },
}));
