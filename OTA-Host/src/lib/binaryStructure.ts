// 二进制工作台的纯函数：MCUboot 结构分区、地址解析、搜索模式转换。

import type { BinaryInfo, ImageInfo } from "@/lib/tauri";

export type StructureTone = "primary" | "success" | "warning" | "muted" | "destructive";

export interface StructureRegion {
  id: string;
  label: string;
  /** 起始偏移（含） */
  start: number;
  /** 结束偏移（不含） */
  end: number;
  tone: StructureTone;
}

/** 十六进制网格中每个字节的背景色（半透明，保持文字可读）。 */
export const REGION_TONE_BG: Record<StructureTone, string> = {
  primary: "bg-primary/10",
  success: "bg-success/10",
  warning: "bg-warning/15",
  muted: "bg-muted/40",
  destructive: "bg-destructive/15",
};

export const REGION_TONE_DOT: Record<StructureTone, string> = {
  primary: "bg-primary",
  success: "bg-success",
  warning: "bg-warning",
  muted: "bg-muted-foreground",
  destructive: "bg-destructive",
};

/**
 * 根据 MCUboot 镜像头推导可高亮的结构分区。
 *
 * 布局：header(hdr_size) | image body(img_size) | protected TLV | unprotected TLV | trailer
 * `trailer_offset` 由后端检查文件末尾 BOOT_MAGIC 得到。
 */
export function buildRegions(info: BinaryInfo, image: ImageInfo | null): StructureRegion[] {
  if (!image || !image.valid || image.header_size <= 0) {
    return [];
  }

  const size = info.size;
  const headerEnd = Math.min(image.header_size, size);
  const bodyEnd = Math.min(headerEnd + image.image_size, size);
  const protectedEnd = Math.min(bodyEnd + image.protect_tlv_size, size);
  const trailerStart =
    info.trailer_offset !== null && info.trailer_offset >= protectedEnd
      ? Math.min(info.trailer_offset, size)
      : null;
  const tlvEnd = trailerStart ?? size;

  const regions: StructureRegion[] = [
    { id: "header", label: "镜像头", start: 0, end: headerEnd, tone: "primary" },
    { id: "body", label: "镜像体", start: headerEnd, end: bodyEnd, tone: "success" },
  ];

  if (protectedEnd > bodyEnd) {
    regions.push({
      id: "protected-tlv",
      label: "受保护 TLV",
      start: bodyEnd,
      end: protectedEnd,
      tone: "warning",
    });
  }
  if (tlvEnd > protectedEnd) {
    regions.push({
      id: "tlv",
      label: "非保护 TLV",
      start: protectedEnd,
      end: tlvEnd,
      tone: "muted",
    });
  }
  if (trailerStart !== null && size > trailerStart) {
    regions.push({
      id: "trailer",
      label: "槽位 trailer",
      start: trailerStart,
      end: size,
      tone: "destructive",
    });
  }

  return regions;
}

export function regionAt(regions: StructureRegion[], offset: number): StructureRegion | null {
  for (const region of regions) {
    if (offset >= region.start && offset < region.end) return region;
  }
  return null;
}

/** 接受 `0x1A0`、`1A0`、`416` 三种写法；无法解析时返回 null。 */
export function parseOffset(text: string): number | null {
  const value = text.trim();
  if (!value) return null;
  const radix = /^0x/i.test(value) || /[a-f]/i.test(value) ? 16 : 10;
  const digits = radix === 16 ? value.replace(/^0x/i, "") : value;
  if (!/^[0-9a-fA-F]+$/.test(digits)) return null;
  const parsed = Number.parseInt(digits, radix);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** 清理 HEX 输入（去掉空格、逗号、横线、0x 前缀）；非法或奇数长度返回 null。 */
export function normalizeHexPattern(text: string): string | null {
  const cleaned = text
    .replace(/0x/gi, "")
    .replace(/[\s,_-]/g, "");
  if (!cleaned || cleaned.length % 2 !== 0) return null;
  if (!/^[0-9a-fA-F]+$/.test(cleaned)) return null;
  return cleaned.toLowerCase();
}

export function asciiToHex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function formatOffset(offset: number): string {
  return `0x${offset.toString(16).toUpperCase().padStart(8, "0")}`;
}
