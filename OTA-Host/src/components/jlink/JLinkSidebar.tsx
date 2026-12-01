import { Download, HardDriveDownload, Loader2, Usb } from "lucide-react";
import { ProbeConnector } from "@/components/probe/ProbeConnector";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { formatHex } from "@/lib/hex";
import { cn, formatBytes } from "@/lib/utils";
import { useFlashStore } from "@/stores/flashStore";
import { useJLinkStore } from "@/stores/jlinkStore";
import { useOtaStore } from "@/stores/otaStore";
import { useSettingsStore } from "@/stores/settingsStore";

const chipClass =
  "terminal-font rounded border border-border bg-muted/40 px-1.5 py-0.5 text-[10px] transition-colors hover:bg-accent disabled:opacity-50";

/** J-Link 右侧栏：探针连接、读取设置、芯片内存映射。 */
export function JLinkSidebar() {
  const flashing = useFlashStore((s) => s.flashing);
  const connected = useOtaStore((s) => s.connected);
  const chipInfo = useOtaStore((s) => s.chipInfo);
  const partition = useSettingsStore((s) => s.partition);

  const address = useJLinkStore((s) => s.address);
  const length = useJLinkStore((s) => s.length);
  const reading = useJLinkStore((s) => s.reading);
  const progress = useJLinkStore((s) => s.progress);
  const error = useJLinkStore((s) => s.error);
  const setAddress = useJLinkStore((s) => s.setAddress);
  const setLength = useJLinkStore((s) => s.setLength);
  const setRange = useJLinkStore((s) => s.setRange);
  const read = useJLinkStore((s) => s.read);
  const readAndSave = useJLinkStore((s) => s.readAndSave);

  const flashRegion = chipInfo?.memory_regions.find((region) => region.kind === "Flash");
  const ramRegion = chipInfo?.memory_regions.find((region) => region.kind === "RAM");

  const quickRanges = [
    flashRegion && { label: "整片 Flash", address: flashRegion.address, size: flashRegion.size },
    { label: "主槽", address: partition.primaryBase, size: partition.slotSize },
    { label: "副槽", address: partition.secondaryBase, size: partition.slotSize },
    ramRegion && { label: "RAM", address: ramRegion.address, size: ramRegion.size },
  ].filter((range): range is { label: string; address: number; size: number } => Boolean(range));

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-3">
      <ProbeConnector disabled={flashing} />

      <section className="space-y-2 border-t pt-2.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold">
          <Usb className="h-3.5 w-3.5 text-primary" />
          读取设置
        </div>

        <div className="grid grid-cols-2 gap-2">
          <label className="space-y-1">
            <span className="text-[10.5px] text-muted-foreground">起始地址</span>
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
            <span className="text-[10.5px] text-muted-foreground">读取长度</span>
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

        <div className="flex flex-col gap-1.5">
          <Button
            size="sm"
            className="h-8 w-full text-xs"
            disabled={!connected || reading}
            onClick={() => void read()}
          >
            {reading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Download className="h-3.5 w-3.5" />
            )}
            读取
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="h-8 w-full text-xs"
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
          <p className="text-[10px] leading-snug text-muted-foreground">
            请先在上方连接 J-Link / ST-LINK 探针。
          </p>
        )}
        {error && (
          <p className="break-words text-[10px] leading-snug text-destructive">{error}</p>
        )}
      </section>

      <section className="space-y-1.5 border-t pt-2.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold">
          <HardDriveDownload className="h-3.5 w-3.5 text-primary" />
          芯片内存映射
          {chipInfo && (
            <span
              className="terminal-font ml-auto max-w-[50%] truncate text-[10px] font-normal text-muted-foreground"
              title={chipInfo.name}
            >
              {chipInfo.name}
            </span>
          )}
        </div>

        {chipInfo ? (
          <div className="divide-y divide-border">
            {chipInfo.memory_regions.map((region) => (
              <div
                key={`${region.kind}-${region.address}-${region.name}`}
                className="flex items-center gap-1.5 py-1.5"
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
                <span className="terminal-font text-[10px]">
                  {formatHex(region.address, 8)}
                </span>
                <span className="min-w-0 flex-1 truncate text-[10px] text-muted-foreground">
                  {region.name || formatBytes(region.size)}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  className="ml-auto h-6 shrink-0 px-1.5 text-[10px]"
                  disabled={reading}
                  onClick={() => setRange(region.address, region.size)}
                >
                  填入
                </Button>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-[10px] leading-snug text-muted-foreground">
            连接探针后，这里会列出芯片的 Flash / RAM 区域，可直接填入读取范围。
          </p>
        )}
      </section>
    </div>
  );
}
