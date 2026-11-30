import { useState } from "react";
import { AlertTriangle, Binary, Copy, Hash, ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useBinaryStore } from "@/stores/binaryStore";
import { useLogStore } from "@/stores/logStore";
import { binaryPages } from "@/lib/binaryPages";
import {
  REGION_TONE_DOT,
  formatOffset,
  regionAt,
} from "@/lib/binaryStructure";
import { cn, formatBytes } from "@/lib/utils";

function hex2(value: number): string {
  return value.toString(16).padStart(2, "0").toUpperCase();
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2 text-[11px]">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="terminal-font min-w-0 truncate text-right" title={value}>
        {value}
      </span>
    </div>
  );
}

export function BinaryInspector() {
  const path = useBinaryStore((s) => s.path);
  const info = useBinaryStore((s) => s.info);
  const imageInfo = useBinaryStore((s) => s.imageInfo);
  const regions = useBinaryStore((s) => s.regions);
  const caret = useBinaryStore((s) => s.caret);
  const edits = useBinaryStore((s) => s.edits);
  const editCount = useBinaryStore((s) => s.editCount);
  const version = useBinaryStore((s) => s.version);
  const setCaret = useBinaryStore((s) => s.setCaret);
  const patchByte = useBinaryStore((s) => s.patchByte);
  const revertByte = useBinaryStore((s) => s.revertByte);
  const addLog = useLogStore((s) => s.addLog);

  const [byteText, setByteText] = useState("");

  const currentByte =
    info && caret < info.size ? (edits.get(caret) ?? binaryPages.read(caret)) : undefined;
  const currentRegion = regionAt(regions, caret);

  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      addLog("success", `${label}已复制到剪贴板`);
    } catch {
      addLog("error", "复制失败：剪贴板不可用");
    }
  };

  const writeByte = () => {
    const text = byteText.trim().replace(/^0x/i, "");
    if (!/^[0-9a-fA-F]{1,2}$/.test(text)) {
      addLog("warn", "请输入 1~2 位十六进制字节，例如 0A");
      return;
    }
    patchByte(caret, Number.parseInt(text, 16));
    setByteText("");
  };

  if (!path || !info) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <Binary className="h-8 w-8 text-muted-foreground/40" />
        <p className="text-xs text-muted-foreground">打开二进制文件后显示文件信息与 MCUboot 结构</p>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-3" data-version={version}>
      <section className="space-y-1.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold">
          <Hash className="h-3.5 w-3.5 text-primary" />
          文件信息
        </div>
        <Row label="大小" value={`${formatBytes(info.size)}（${info.size} B）`} />
        <Row label="CRC32" value={`0x${info.crc32.toString(16).toUpperCase().padStart(8, "0")}`} />
        <div className="flex items-center gap-1.5">
          <span className="shrink-0 text-[11px] text-muted-foreground">SHA256</span>
          <span className="terminal-font min-w-0 flex-1 truncate text-[10px]" title={info.sha256}>
            {info.sha256}
          </span>
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 shrink-0"
            onClick={() => void copy(info.sha256, "SHA256")}
          >
            <Copy className="h-3 w-3" />
          </Button>
        </div>
        <Row label="修改" value={`${editCount} 字节`} />
      </section>

      <section className="space-y-1.5 border-t pt-2.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold">
          <Binary className="h-3.5 w-3.5 text-primary" />
          MCUboot 结构
        </div>
        {regions.length === 0 ? (
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            未检测到有效的 MCUboot 镜像头，按普通二进制文件查看/编辑。
          </p>
        ) : (
          <div className="space-y-1">
            {regions.map((region) => {
              const active = currentRegion?.id === region.id;
              return (
                <button
                  key={region.id}
                  type="button"
                  onClick={() => setCaret(region.start)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[11px] transition-colors hover:bg-accent",
                    active && "bg-accent/70"
                  )}
                >
                  <span className={cn("h-2 w-2 shrink-0 rounded-full", REGION_TONE_DOT[region.tone])} />
                  <span className="min-w-0 flex-1 truncate">{region.label}</span>
                  <span className="terminal-font shrink-0 text-[10px] text-muted-foreground">
                    {formatOffset(region.start)}
                  </span>
                  <span className="w-14 shrink-0 text-right text-[10px] text-muted-foreground">
                    {formatBytes(region.end - region.start)}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {imageInfo?.valid && (
        <section className="space-y-1.5 border-t pt-2.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold">
            <ShieldAlert className="h-3.5 w-3.5 text-primary" />
            镜像摘要
          </div>
          <Row label="版本" value={imageInfo.version ?? "—"} />
          <Row label="Header" value={formatBytes(imageInfo.header_size)} />
          <Row label="镜像体" value={formatBytes(imageInfo.image_size)} />
          <Row
            label="安全计数器"
            value={imageInfo.security_counter === null ? "缺失" : String(imageInfo.security_counter)}
          />
          <Row label="哈希" value={imageInfo.hash_algorithm ?? "—"} />
          <Row
            label="哈希校验"
            value={
              imageInfo.hash_match === null
                ? "未校验"
                : imageInfo.hash_match
                  ? "通过"
                  : "失败"
            }
          />
        </section>
      )}

      <section className="space-y-1.5 border-t pt-2.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold">
          <Binary className="h-3.5 w-3.5 text-primary" />
          字节编辑
        </div>
        <div className="flex items-center justify-between text-[11px]">
          <span className="text-muted-foreground">当前偏移</span>
          <span className="terminal-font">{formatOffset(caret)}</span>
        </div>
        <div className="flex items-center justify-between text-[11px]">
          <span className="text-muted-foreground">当前值</span>
          <span className="terminal-font">
            {currentByte === undefined ? "加载中…" : `0x${hex2(currentByte)}`}
          </span>
        </div>
        <div className="flex gap-1.5">
          <Input
            value={byteText}
            onChange={(event) => setByteText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") writeByte();
            }}
            placeholder="新值，如 0A"
            spellCheck={false}
            className="terminal-font h-8 text-xs"
          />
          <Button size="sm" className="h-8 shrink-0" onClick={writeByte}>
            写入
          </Button>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="h-7 w-full text-[11px]"
          disabled={!edits.has(caret)}
          onClick={() => revertByte(caret)}
        >
          恢复此字节
        </Button>
        <p className="text-[10px] leading-relaxed text-muted-foreground">
          直接点击十六进制网格中的字节，输入两位十六进制可快速覆盖。
        </p>
      </section>

      {imageInfo?.valid && editCount > 0 && (
        <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 p-2 text-[10px] leading-relaxed text-warning">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            当前文件是已签名的 MCUboot 镜像。任意字节修改都会破坏 ECDSA 签名与哈希
            TLV，设备会拒绝启动该镜像；如需生效请在修改后重新签名。
          </span>
        </div>
      )}
    </div>
  );
}
