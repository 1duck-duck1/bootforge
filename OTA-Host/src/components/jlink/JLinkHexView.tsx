import { useEffect, useMemo, useRef, useState } from "react";
import { BinaryPageCache } from "@/lib/binaryPages";

const ROW_BYTES = 16;
const ROW_HEIGHT = 22;
const OVERSCAN_ROWS = 12;
const CELL_WIDTH = 23;
const CELL_GAP = 1;
const OFFSET_WIDTH = 78;

function hex2(value: number): string {
  return value.toString(16).padStart(2, "0").toUpperCase();
}

function address8(value: number): string {
  return value.toString(16).toUpperCase().padStart(8, "0");
}

/**
 * J-Link 读取结果的只读十六进制视图。
 *
 * 与二进制查看一致：按 8 KB 分页从落盘文件读取、虚拟滚动，只渲染视口内的行；
 * 行首显示芯片绝对地址（读取起始地址 + 行偏移）。
 */
export function JLinkHexView({
  path,
  size,
  baseAddress,
}: {
  path: string;
  size: number;
  baseAddress: number;
}) {
  // 父组件每次读取后用 key 重新挂载，这里按实例创建分页缓存避免旧数据残留。
  const cache = useMemo(() => new BinaryPageCache(), []);
  const [version, setVersion] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);

  const totalRows = Math.ceil(size / ROW_BYTES);
  const visibleRows = Math.max(1, Math.ceil(viewportHeight / ROW_HEIGHT));
  const startRow = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN_ROWS);
  const endRow = Math.min(totalRows, startRow + visibleRows + OVERSCAN_ROWS * 2);

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const update = () => setViewportHeight(element.clientHeight);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // 只请求视口覆盖的页；页面到达后自增 version 触发重绘。
  useEffect(() => {
    if (size === 0) return;
    void cache.ensureRange(
      path,
      startRow * ROW_BYTES,
      Math.min(size, endRow * ROW_BYTES),
      () => setVersion((value) => value + 1),
      () => {
        /* 分页失败时保留 "--" 占位 */
      }
    );
  }, [cache, path, size, startRow, endRow]);

  const rows = [];
  for (let row = startRow; row < endRow; row += 1) {
    const rowStart = row * ROW_BYTES;
    if (rowStart >= size) break;

    const hexCells = [];
    const asciiCells = [];
    for (let column = 0; column < ROW_BYTES; column += 1) {
      const absolute = rowStart + column;
      if (absolute >= size) break;

      const value = cache.read(absolute);
      const printable = value !== undefined && value >= 0x20 && value <= 0x7e;

      hexCells.push(
        <span
          key={absolute}
          className={
            value === undefined
              ? "inline-flex h-[18px] select-none items-center justify-center text-[11px] uppercase tabular-nums text-muted-foreground/40"
              : "inline-flex h-[18px] select-none items-center justify-center text-[11px] uppercase tabular-nums text-foreground"
          }
          style={{ width: CELL_WIDTH }}
        >
          {value === undefined ? "--" : hex2(value)}
        </span>
      );
      asciiCells.push(
        <span
          key={absolute}
          className="inline-flex h-[18px] select-none items-center justify-center text-[11px] text-muted-foreground"
          style={{ width: 9 }}
        >
          {value === undefined ? "·" : printable ? String.fromCharCode(value) : "."}
        </span>
      );
    }

    rows.push(
      <div key={row} className="flex items-center" style={{ height: ROW_HEIGHT }}>
        <span
          className="shrink-0 select-none pr-2 text-right text-[11px] tabular-nums text-muted-foreground/60"
          style={{ width: OFFSET_WIDTH }}
        >
          {address8(baseAddress + rowStart)}
        </span>
        <span className="flex" style={{ gap: CELL_GAP }}>
          {hexCells}
        </span>
        <span className="ml-3 flex">{asciiCells}</span>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-version={version}>
      <div className="flex h-6 shrink-0 items-center border-b border-border/60 px-2 text-[10px] uppercase tracking-wide text-muted-foreground">
        <span className="shrink-0" style={{ width: OFFSET_WIDTH }}>
          Address
        </span>
        <span className="flex" style={{ gap: CELL_GAP }}>
          {Array.from({ length: ROW_BYTES }, (_, index) => (
            <span key={index} className="text-center" style={{ width: CELL_WIDTH }}>
              {index.toString(16).toUpperCase().padStart(2, "0")}
            </span>
          ))}
        </span>
        <span className="ml-3">ASCII</span>
      </div>

      <div
        ref={containerRef}
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        className="min-h-0 flex-1 overflow-auto py-1"
      >
        <div className="w-max px-2">
          <div style={{ height: startRow * ROW_HEIGHT }} />
          {rows}
          <div style={{ height: Math.max(0, (totalRows - endRow) * ROW_HEIGHT) }} />
        </div>
      </div>
    </div>
  );
}
