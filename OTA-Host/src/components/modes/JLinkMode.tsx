import { useMemo } from "react";
import {
  Copy,
  Download,
  ExternalLink,
  HardDriveDownload,
  Loader2,
  Usb,
} from "lucide-react";
import { LogPanel } from "@/components/log/LogPanel";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { formatHex } from "@/lib/hex";
import { cn, formatBytes } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import { useBinaryStore } from "@/stores/binaryStore";
import { useJLinkStore } from "@/stores/jlinkStore";
import { useLogStore } from "@/stores/logStore";
import { useOtaStore } from "@/stores/otaStore";
import { useSettingsStore } from "@/stores/settingsStore";

/** 把后端返回的 HEX 预览格式化成 偏移 + 16 字节 + ASCII 的经典 hexdump。 */
function formatPreview(previewHex: string, baseAddress: number): string {
  const bytes: number[] = [];
  for (let index = 0; index + 1 < previewHex.length; index += 2) {
    bytes.push(Number.parseInt(previewHex.slice(index, index + 2), 16));
  }

  const lines: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 16) {
    const slice = bytes.slice(offset, offset + 16);
    const hexPart = slice
      .map((byte) => byte.toString(16).toUpperCase().padStart(2, "0"))
      .join(" ")
      .padEnd(47, " ");
    const ascii = slice
      .map((byte) => (byte >= 0x20 && byte < 0x7f ? String.fromCharCode(byte) : "."))
      .join("");
    lines.push(
      `${(baseAddress + offset).toString(16).toUpperCase().padStart(8, "0")}  ${hexPart}  |${ascii}|`
    );
  }
  return lines.join("\n");
}

const chipClass =
  "terminal-font rounded border border-border bg-muted/40 px-1.5 py-0.5 text-[10px] transition-colors hover:bg-accent disabled:opacity-50";

export function JLinkMode() {
  const connected = useOtaStore((state) => state.connected);
  const chipInfo = useOtaStore((state) => state.chipInfo);
  const partition = useSettingsStore((state) => state.partition);

  const address = useJLinkStore((state) => state.address);
  const length = useJLinkStore((state) => state.length);
  const reading = useJLinkStore((state) => state.reading);
  const progress = useJLinkStore((state) => state.progress);
  const result = useJLinkStore((state) => state.result);
  const error = useJLinkStore((state) => state.error);
  const setAddress = useJLinkStore((state) => state.setAddress);
  const setLength = useJLinkStore((state) => state.setLength);
  const setRange = useJLinkStore((state) => state.setRange);
  const read = useJLinkStore((state) => state.read);
  const readAndSave = useJLinkStore((state) => state.readAndSave);
  const clearResult = useJLinkStore((state) => state.clearResult);
  const addLog = useLogStore((state) => state.addLog);

  const flashRegion = chipInfo?.memory_regions.find((region) => region.kind === "Flash");
  const ramRegion = chipInfo?.memory_regions.find((region) => region.kind === "RAM");

  const quickRanges = [
    flashRegion && { label: "整片 Flash", address: flashRegion.address, size: flashRegion.size },
    { label: "主槽", address: partition.primaryBase, size: partition.slotSize },
    { label: "副槽", address: partition.secondaryBase, size: partition.slotSize },
    ramRegion && { label: "RAM", address: ramRegion.address, size: ramRegion.size },
  ].filter((range): range is { label: string; address: number; size: number } => Boolean(range));

  const preview = useMemo(
    () => (result ? formatPreview(result.preview_hex, result.address) : ""),
    [result]
  );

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
          <p className="truncate text-[10.5px] text-muted-foreground">
            通过 probe-rs 直接读取 Flash / RAM，可预览或导出 .bin
          </p>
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

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="grid items-start gap-2 p-1 md:grid-cols-2">
          <Card>
              <CardHeader className="flex flex-row items-center gap-2 p-3 pb-1">
                <Usb className="h-4 w-4 text-primary" />
                <CardTitle className="text-sm">读取设置</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3 p-3 pt-2">
                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-1">
                    <span className="text-[11px] text-muted-foreground">起始地址</span>
                    <Input
                      value={address}
                      onChange={(event) => setAddress(event.target.value)}
                      placeholder="0x08000000"
                      className="terminal-font h-8 text-xs"
                      spellCheck={false}
                      disabled={reading}
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[11px] text-muted-foreground">读取长度</span>
                    <Input
                      value={length}
                      onChange={(event) => setLength(event.target.value)}
                      placeholder="0x100000"
                      className="terminal-font h-8 text-xs"
                      spellCheck={false}
                      disabled={reading}
                    />
                  </label>
                </div>

                <div className="flex flex-wrap gap-1">
                  {quickRanges.map((range) => (
                    <button
                      key={range.label}
                      type="button"
                      className={chipClass}
                      disabled={reading}
                      onClick={() => setRange(range.address, range.size)}
                      title={`${formatHex(range.address, 8)} + ${formatBytes(range.size)}`}
                    >
                      {range.label}
                    </button>
                  ))}
                </div>

                <div className="flex gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    className="flex-1"
                    disabled={!connected || reading}
                    onClick={() => void read()}
                  >
                    {reading ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Download className="h-3.5 w-3.5" />
                    )}
                    读取预览
                  </Button>
                  <Button
                    size="sm"
                    className="flex-1"
                    disabled={!connected || reading}
                    onClick={() => void readAndSave()}
                  >
                    <HardDriveDownload className="h-3.5 w-3.5" />
                    读取并保存
                  </Button>
                </div>

                {reading && (
                  <div className="space-y-1">
                    <Progress value={progress} />
                    <p className="text-right text-[10px] text-muted-foreground">
                      {Math.round(progress)}%
                    </p>
                  </div>
                )}

                {!connected && (
                  <p className="text-[10.5px] leading-snug text-muted-foreground">
                    请先在右侧“调试探针”中选择 J-Link / ST-LINK 并连接。
                  </p>
                )}
                {error && (
                  <p className="break-words text-[10.5px] leading-snug text-destructive">{error}</p>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="flex flex-row items-center gap-2 p-3 pb-1">
                <HardDriveDownload className="h-4 w-4 text-primary" />
                <CardTitle className="text-sm">芯片内存映射</CardTitle>
                {chipInfo && (
                  <span className="terminal-font ml-auto max-w-[55%] truncate text-[10px] text-muted-foreground">
                    {chipInfo.name}
                  </span>
                )}
              </CardHeader>
              <CardContent className="p-3 pt-1">
                {chipInfo ? (
                  <div className="divide-y divide-border">
                    {chipInfo.memory_regions.map((region) => (
                      <div
                        key={`${region.kind}-${region.address}-${region.name}`}
                        className="flex items-center gap-2 py-1.5"
                      >
                        <span
                          className={cn(
                            "shrink-0 rounded border px-1 py-0.5 text-[9px]",
                            region.kind === "Flash"
                              ? "border-primary/40 text-primary"
                              : "border-border text-muted-foreground"
                          )}
                        >
                          {region.kind}
                        </span>
                        <span className="terminal-font text-[10.5px]">
                          {formatHex(region.address, 8)}
                        </span>
                        <span className="truncate text-[10px] text-muted-foreground">
                          {region.name || formatBytes(region.size)}
                        </span>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="ml-auto h-6 shrink-0 px-2 text-[10px]"
                          disabled={reading}
                          onClick={() => setRange(region.address, region.size)}
                        >
                          填入
                        </Button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-[10.5px] leading-snug text-muted-foreground">
                    连接探针后，这里会列出芯片的 Flash / RAM 区域，可直接填入读取范围。
                  </p>
                )}
              </CardContent>
            </Card>

          <Card className="min-w-0 md:col-span-2">
            <CardHeader className="flex flex-row items-center gap-2 p-3 pb-1">
              <CardTitle className="text-sm">读取结果</CardTitle>
              {result && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="ml-auto h-7 px-2 text-[10px]"
                  onClick={clearResult}
                >
                  清空
                </Button>
              )}
            </CardHeader>
            <CardContent className="space-y-3 p-3 pt-2">
              {result ? (
                <>
                  <div className="grid grid-cols-2 gap-2 text-[11px]">
                    <div>
                      <p className="text-muted-foreground">起始地址</p>
                      <p className="terminal-font">{formatHex(result.address, 8)}</p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">读取长度</p>
                      <p className="terminal-font">{formatBytes(result.length)}</p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">耗时</p>
                      <p>{result.elapsed_ms} ms</p>
                    </div>
                    <div className="min-w-0">
                      <p className="text-muted-foreground">输出文件</p>
                      <p className="truncate" title={result.output_path ?? "未保存"}>
                        {result.output_path ?? "未保存（仅预览）"}
                      </p>
                    </div>
                    <div className="col-span-2 min-w-0">
                      <p className="text-muted-foreground">SHA-256</p>
                      <p className="terminal-font break-all text-[10px]">{result.sha256}</p>
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    <Button variant="outline" size="sm" onClick={() => void copySha()}>
                      <Copy className="h-3.5 w-3.5" />
                      复制 SHA-256
                    </Button>
                    {result.output_path && (
                      <Button variant="outline" size="sm" onClick={openInBinary}>
                        <ExternalLink className="h-3.5 w-3.5" />
                        在二进制查看中打开
                      </Button>
                    )}
                  </div>

                  <div>
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <span className="text-[11px] font-medium">预览（前 4 KB）</span>
                      <span className="text-[10px] text-muted-foreground">
                        {formatHex(result.address, 8)}
                      </span>
                    </div>
                    <pre className="terminal-font max-h-[440px] overflow-auto rounded-lg border border-border bg-muted/30 p-2 text-[10.5px] leading-relaxed">{preview}</pre>
                  </div>
                </>
              ) : (
                <p className="text-[10.5px] leading-relaxed text-muted-foreground">
                  “读取预览”只取回前 4 KB 并计算整段 SHA-256；“读取并保存”会弹出保存对话框，把完整范围写成 .bin。
                </p>
              )}
            </CardContent>
          </Card>
        </div>
      </div>

      <LogPanel className="mx-0 mb-0" />
    </div>
  );
}
