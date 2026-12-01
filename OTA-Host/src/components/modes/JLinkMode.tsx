import { Copy, ExternalLink, HardDriveDownload } from "lucide-react";
import { JLinkHexView } from "@/components/jlink/JLinkHexView";
import { LogPanel } from "@/components/log/LogPanel";
import { Button } from "@/components/ui/button";
import { formatHex } from "@/lib/hex";
import { cn, formatBytes } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import { useBinaryStore } from "@/stores/binaryStore";
import { useJLinkStore } from "@/stores/jlinkStore";
import { useLogStore } from "@/stores/logStore";
import { useOtaStore } from "@/stores/otaStore";

export function JLinkMode() {
  const connected = useOtaStore((state) => state.connected);
  const result = useJLinkStore((state) => state.result);
  const resultVersion = useJLinkStore((state) => state.resultVersion);
  const clearResult = useJLinkStore((state) => state.clearResult);
  const addLog = useLogStore((state) => state.addLog);

  const copySha = async () => {
    if (!result) return;
    try {
      await navigator.clipboard.writeText(result.sha256);
      addLog("info", "SHA-256 已复制到剪贴板");
    } catch (copyError) {
      addLog("warn", `复制失败: ${copyError}`);
    }
  };

  const openInBinary = () => {
    if (!result?.output_path) return;
    void useBinaryStore.getState().open(result.output_path);
    useAppStore.getState().setMode("binary");
  };

  return (
    <div className="surface-strong relative flex h-full min-h-0 flex-col gap-2 overflow-hidden rounded-[14px] p-2">
      <div className="flex items-center gap-2 px-1">
        <HardDriveDownload className="h-4 w-4 text-primary" />
        <div className="min-w-0">
          <h2 className="text-sm font-semibold">J-Link 内存读取</h2>
        </div>
        <span
          className={cn(
            "ml-auto shrink-0 rounded-full border px-2 py-0.5 text-[10px]",
            connected
              ? "border-success/40 text-success"
              : "border-border text-muted-foreground"
          )}
        >
          {connected ? "探针已连接" : "探针未连接"}
        </span>
      </div>

      <div className="min-h-0 flex-1 overflow-hidden rounded-lg border bg-background/40">
        {result?.output_path ? (
          <div className="flex h-full min-h-0 flex-col">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border/60 px-2 py-1.5 text-[10.5px] text-muted-foreground">
              <span>
                地址{" "}
                <span className="terminal-font text-foreground">
                  {formatHex(result.address, 8)}
                </span>
              </span>
              <span>
                长度{" "}
                <span className="terminal-font text-foreground">
                  {formatBytes(result.length)}
                </span>
              </span>
              <span>
                耗时 <span className="text-foreground">{result.elapsed_ms} ms</span>
              </span>
              <span className="flex min-w-0 items-center gap-1">
                SHA-256
                <span
                  className="terminal-font truncate text-foreground"
                  title={result.sha256}
                >
                  {result.sha256}
                </span>
              </span>
              <div className="ml-auto flex shrink-0 items-center gap-1">
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[10px]"
                  onClick={() => void copySha()}
                >
                  <Copy className="h-3 w-3" />
                  复制哈希
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[10px]"
                  onClick={openInBinary}
                >
                  <ExternalLink className="h-3 w-3" />
                  二进制查看
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[10px]"
                  onClick={clearResult}
                >
                  清空
                </Button>
              </div>
            </div>
            <div className="min-h-0 flex-1">
              <JLinkHexView
                key={resultVersion}
                path={result.output_path}
                size={result.length}
                baseAddress={result.address}
              />
            </div>
          </div>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
            <HardDriveDownload className="h-10 w-10 text-muted-foreground/40" />
            <p className="text-sm font-medium">尚未读取内存</p>
            <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
              在右侧“读取设置”中选择起始地址与长度，点击“读取”后，
              结果会以十六进制视图显示，可直接滚动浏览完整范围。
            </p>
          </div>
        )}
      </div>

      <LogPanel className="mx-0 mb-0" />
    </div>
  );
}
