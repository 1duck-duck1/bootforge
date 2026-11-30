import { open, save } from "@tauri-apps/plugin-dialog";

const BINARY_FILTERS = [
  { name: "二进制文件", extensions: ["bin", "img", "hex", "elf", "dat"] },
  { name: "所有文件", extensions: ["*"] },
];

export async function pickBinaryFile(): Promise<string | null> {
  const picked = await open({
    title: "打开二进制文件",
    multiple: false,
    filters: BINARY_FILTERS,
  });
  return typeof picked === "string" ? picked : null;
}

export async function pickBinarySavePath(defaultPath: string): Promise<string | null> {
  const picked = await save({
    title: "另存二进制文件",
    defaultPath,
    filters: [{ name: "二进制文件", extensions: ["bin", "img", "dat"] }],
  });
  return typeof picked === "string" ? picked : null;
}

export function patchedPath(path: string): string {
  return path.replace(/\.(bin|img|dat)$/i, "") + "_patched.bin";
}
