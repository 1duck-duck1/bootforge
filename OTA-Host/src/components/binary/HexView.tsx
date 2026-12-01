import { useEffect, useMemo, useRef, useState } from "react";
import { binaryPages } from "@/lib/binaryPages";
import { REGION_TONE_BG, regionAt } from "@/lib/binaryStructure";
import { useBinaryStore } from "@/stores/binaryStore";
import { cn } from "@/lib/utils";

const ROW_BYTES = 16;
const ROW_HEIGHT = 22;
const OVERSCAN_ROWS = 12;
const CELL_WIDTH = 23;
const CELL_GAP = 1;
const OFFSET_WIDTH = 78;

function hex2(value: number): string {
  return value.toString(16).padStart(2, "0").toUpperCase();
}

/**
 * 虚拟滚动的十六进制视图。
 *
 * 只渲染视口内（含 overscan）的行，字节值从分页缓存同步读取；页面尚未
 * 到达时显示 `--`。点击字节设置光标，直接输入十六进制即可覆盖写入。
 */
export function HexView() {
  const path = useBinaryStore((s) => s.path);
  const size = useBinaryStore((s) => s.info?.size ?? 0);
  const version = useBinaryStore((s) => s.version);
  const caret = useBinaryStore((s) => s.caret);
  const caretSeq = useBinaryStore((s) => s.caretSeq);
  const edits = useBinaryStore((s) => s.edits);
  const regions = useBinaryStore((s) => s.regions);
  const search = useBinaryStore((s) => s.search);
  const setCaret = useBinaryStore((s) => s.setCaret);
  const patchByte = useBinaryStore((s) => s.patchByte);
  const loadRange = useBinaryStore((s) => s.loadRange);

  const containerRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [editing, setEditing] = useState<number | null>(null);
  const [editText, setEditText] = useState("");

  const totalRows = Math.ceil(size / ROW_BYTES);
  const visibleRows = Math.max(1, Math.ceil(viewportHeight / ROW_HEIGHT));
  const startRow = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN_ROWS);
  const endRow = Math.min(totalRows, startRow + visibleRows + OVERSCAN_ROWS * 2);

  // 视口尺寸变化
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const update = () => setViewportHeight(element.clientHeight);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // 切换文件后回到顶部并取消内联编辑
  useEffect(() => {
    setScrollTop(0);
    setEditing(null);
    setEditText("");
    if (containerRef.current) {
      containerRef.current.scrollTop = 0;
    }
  }, [path]);

  // 光标跳转后保证可见（搜索 / 结构跳转）；重复点击同一位置也会重新滚动
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const rowTop = Math.floor(caret / ROW_BYTES) * ROW_HEIGHT;
    if (rowTop < element.scrollTop) {
      element.scrollTop = rowTop;
    } else if (rowTop + ROW_HEIGHT > element.scrollTop + element.clientHeight) {
      element.scrollTop = rowTop + ROW_HEIGHT - element.clientHeight;
    }
  }, [caret, caretSeq]);

  // 只请求视口覆盖的页
  useEffect(() => {
    if (!path || size === 0) return;
    loadRange(startRow * ROW_BYTES, Math.min(size, endRow * ROW_BYTES));
  }, [path, size, startRow, endRow, loadRange]);

  const patternLength = useMemo(() => {
    if (!search.pattern) return 0;
    return search.mode === "hex"
      ? Math.floor(search.pattern.replace(/[^0-9a-fA-F]/g, "").length / 2)
      : new TextEncoder().encode(search.pattern).length;
  }, [search.pattern, search.mode]);

  const hitBytes = useMemo(() => {
    const set = new Set<number>();
    if (patternLength <= 0) return set;
    for (const start of search.results.slice(0, 300)) {
      for (let i = 0; i < patternLength; i += 1) {
        set.add(start + i);
      }
    }
    return set;
  }, [search.results, patternLength]);

  const currentHit =
    search.index >= 0 ? (search.results[search.index] ?? -1) : -1;

  const beginEdit = (offset: number, initial?: string) => {
    const current = edits.get(offset) ?? binaryPages.read(offset);
    setEditText(
      initial ??
        (current === undefined ? "" : hex2(current))
    );
    setEditing(offset);
    setCaret(offset);
  };

  const commitEdit = (text: string) => {
    const value = Number.parseInt(text, 16);
    if (editing !== null && text.length > 0 && Number.isFinite(value)) {
      patchByte(editing, value);
    }
    setEditing(null);
    setEditText("");
  };

  const selectByte = (offset: number) => {
    if (editing !== null) {
      commitEdit(editText);
    }
    containerRef.current?.focus({ preventScroll: true });
    setCaret(offset);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (editing !== null || size === 0) return;

    let next = caret;
    switch (event.key) {
      case "ArrowRight":
        next += 1;
        break;
      case "ArrowLeft":
        next -= 1;
        break;
      case "ArrowDown":
        next += ROW_BYTES;
        break;
      case "ArrowUp":
        next -= ROW_BYTES;
        break;
      case "PageDown":
        next += ROW_BYTES * visibleRows;
        break;
      case "PageUp":
        next -= ROW_BYTES * visibleRows;
        break;
      case "Home":
        next = Math.floor(caret / ROW_BYTES) * ROW_BYTES;
        break;
      case "End":
        next = Math.floor(caret / ROW_BYTES) * ROW_BYTES + ROW_BYTES - 1;
        break;
      case "Enter":
        event.preventDefault();
        beginEdit(caret);
        return;
      default:
        if (/^[0-9a-fA-F]$/.test(event.key)) {
          event.preventDefault();
          beginEdit(caret, event.key.toUpperCase());
          return;
        }
        return;
    }

    event.preventDefault();
    setCaret(next);
  };

  const rows = [];
  for (let row = startRow; row < endRow; row += 1) {
    const rowStart = row * ROW_BYTES;
    if (rowStart >= size) break;
    const hexCells = [];
    const asciiCells = [];

    for (let column = 0; column < ROW_BYTES; column += 1) {
      const absolute = rowStart + column;
      if (absolute >= size) break;

      const value = edits.get(absolute) ?? binaryPages.read(absolute);
      const region = regionAt(regions, absolute);
      const dirty = edits.has(absolute);
      const isCaret = absolute === caret;
      const isHit = hitBytes.has(absolute);
      const isCurrent =
        currentHit >= 0 && absolute >= currentHit && absolute < currentHit + patternLength;
      const printable = value !== undefined && value >= 0x20 && value <= 0x7e;

      if (editing === absolute) {
        hexCells.push(
          <input
            key={absolute}
            autoFocus
            value={editText}
            maxLength={2}
            inputMode="text"
            spellCheck={false}
            onChange={(event) => {
              const text = event.target.value.replace(/[^0-9a-fA-F]/g, "").slice(0, 2);
              setEditText(text);
              if (text.length === 2) {
                commitEdit(text);
              }
            }}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Enter") {
                commitEdit(editText);
              } else if (event.key === "Escape") {
                setEditing(null);
                setEditText("");
              }
            }}
            onBlur={() => {
              if (editText.length === 1) commitEdit(editText);
            }}
            className="h-[18px] rounded-[3px] border border-primary bg-background px-0 text-center text-[11px] uppercase text-foreground outline-none"
            style={{ width: CELL_WIDTH }}
          />
        );
      } else {
        hexCells.push(
          <span
            key={absolute}
            onMouseDown={(event) => {
              event.preventDefault();
              selectByte(absolute);
            }}
            className={cn(
              "inline-flex h-[18px] cursor-text select-none items-center justify-center rounded-[3px] text-[11px] uppercase tabular-nums",
              value === undefined ? "text-muted-foreground/40" : "text-foreground",
              region && REGION_TONE_BG[region.tone],
              isHit && "bg-warning/25",
              isCurrent && "bg-warning/60 text-warning-foreground",
              dirty && "bg-primary/25 font-semibold",
              isCaret && "bg-primary text-primary-foreground"
            )}
            style={{ width: CELL_WIDTH }}
          >
            {value === undefined ? "--" : hex2(value)}
          </span>
        );
      }

      asciiCells.push(
        <span
          key={absolute}
          onMouseDown={(event) => {
            event.preventDefault();
            selectByte(absolute);
          }}
          className={cn(
            "inline-flex h-[18px] cursor-text select-none items-center justify-center text-[11px]",
            isCaret ? "bg-primary text-primary-foreground" : "text-muted-foreground",
            isCurrent && !isCaret && "bg-warning/60 text-warning-foreground"
          )}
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
          {rowStart.toString(16).toUpperCase().padStart(8, "0")}
        </span>
        <span className="flex" style={{ gap: CELL_GAP }}>
          {hexCells}
        </span>
        <span className="ml-3 flex">
          {asciiCells}
        </span>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-version={version}>
      <div className="flex h-6 shrink-0 items-center border-b border-border/60 px-2 text-[10px] uppercase tracking-wide text-muted-foreground">
        <span className="shrink-0" style={{ width: OFFSET_WIDTH }}>
          Offset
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
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        className="min-h-0 flex-1 overflow-auto py-1 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/40"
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
