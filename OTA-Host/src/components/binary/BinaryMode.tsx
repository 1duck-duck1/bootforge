import { useEffect, useState } from "react";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { Binary, FolderOpen, Loader2 } from "lucide-react";
import { LogPanel } from "@/components/log/LogPanel";
import { Button } from "@/components/ui/button";
import { pickBinaryFile } from "@/lib/binaryDialog";
import { useBinaryStore } from "@/stores/binaryStore";
import { cn } from "@/lib/utils";
import { BinaryToolbar } from "./BinaryToolbar";
import { HexView } from "./HexView";

/**
 * 二进制工作台：分页十六进制查看 + 覆盖编辑 + 补丁保存。
 *
 * 支持把文件直接拖进窗口打开；保存默认另存并生成 .bak 备份，
 * 也可以直接覆盖当前文件（后端同样先备份再原子替换）。
 */
export function BinaryMode() {
  const path = useBinaryStore((s) => s.path);
  const info = useBinaryStore((s) => s.info);
  const loading = useBinaryStore((s) => s.loading);
  const open = useBinaryStore((s) => s.open);
  const [isDragging, setIsDragging] = useState(false);

  useEffect(() => {
    // 浏览器预览没有 Tauri 拖放接口
    if (!("__TAURI_INTERNALS__" in window)) return;
    const webview = getCurrentWebviewWindow();

    const unlisten = webview.onDragDropEvent((event) => {
      if (event.payload.type === "enter") {
        setIsDragging(true);
        return;
      }
      if (event.payload.type === "drop") {
        setIsDragging(false);
        const dropped = event.payload.paths?.[0];
        if (dropped) void open(dropped);
        return;
      }
      if (event.payload.type === "leave") {
        setIsDragging(false);
      }
    });

    return () => {
      unlisten.then((fn) => fn());
    };
  }, [open]);

  const pickOpen = async () => {
    const file = await pickBinaryFile();
    if (file) void open(file);
  };

  return (
    <div
      className={cn(
        "surface-strong relative flex h-full min-h-0 flex-col gap-2 overflow-hidden rounded-[14px] p-2",
        isDragging && "ring-2 ring-inset ring-primary"
      )}
    >
      {isDragging && (
        <div className="absolute inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm">
          <div className="flex flex-col items-center gap-3 rounded-lg border-2 border-dashed border-primary bg-primary/5 p-6">
            <Binary className="h-12 w-12 animate-bounce text-primary" />
            <p className="text-lg font-medium text-primary">释放以打开二进制文件</p>
            <p className="text-xs text-muted-foreground">支持 .bin / .img / .hex / .elf / .dat</p>
          </div>
        </div>
      )}

      <BinaryToolbar />

      <div className="min-h-0 flex-1 overflow-hidden rounded-lg border bg-background/40">
        {loading && !info ? (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            正在读取文件…
          </div>
        ) : path && info ? (
          <HexView />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
            <FolderOpen className="h-10 w-10 text-muted-foreground/40" />
            <div>
              <p className="text-sm font-medium">拖入或打开一个二进制文件</p>
              <p className="mt-1 max-w-md text-xs leading-relaxed text-muted-foreground">
                按 8 KB 分页读取，可查看/搜索十六进制与 ASCII，点击字节即可覆盖编辑。
                保存时自动生成 .bak 备份，并优先另存为副本。
              </p>
            </div>
            <Button onClick={() => void pickOpen()}>
              <FolderOpen className="h-4 w-4" />
              选择文件
            </Button>
          </div>
        )}
      </div>

      <LogPanel className="mx-0 mb-0" />
    </div>
  );
}
