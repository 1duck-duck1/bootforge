import { create } from "zustand";
import { persist } from "zustand/middleware";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { save } from "@tauri-apps/plugin-dialog";
import { readMemory, type MemoryReadResult } from "@/lib/tauri";
import { formatHex, parseHexNumber } from "@/lib/hex";
import { formatBytes } from "@/lib/utils";
import { useLogStore } from "./logStore";
import { useOtaStore } from "./otaStore";

const MAX_READ_LEN = 16 * 1024 * 1024;

interface JLinkStore {
  address: string;
  length: string;
  reading: boolean;
  progress: number;
  result: MemoryReadResult | null;
  /** 每次读取成功后自增，驱动十六进制视图重建分页缓存 */
  resultVersion: number;
  error: string | null;

  setAddress: (value: string) => void;
  setLength: (value: string) => void;
  setRange: (address: number, length: number) => void;
  read: (outputPath?: string) => Promise<void>;
  readAndSave: () => Promise<void>;
  clearResult: () => void;
}

export const useJLinkStore = create<JLinkStore>()(
  persist(
    (set, get) => ({
      address: "0x08000000",
      length: "0x100000",
      reading: false,
      progress: 0,
      result: null,
      resultVersion: 0,
      error: null,

      setAddress: (address) => set({ address }),
      setLength: (length) => set({ length }),
      setRange: (address, length) =>
        set({ address: formatHex(address, 8), length: formatHex(length, 8) }),

      read: async (outputPath) => {
        const addLog = useLogStore.getState().addLog;
        if (!useOtaStore.getState().connected) {
          addLog("warn", "请先连接调试探针");
          return;
        }

        const address = parseHexNumber(get().address);
        const length = parseHexNumber(get().length);
        if (address === null) {
          addLog("warn", "起始地址无效，示例：0x08000000");
          return;
        }
        if (length === null || length <= 0) {
          addLog("warn", "读取长度无效，示例：0x100000");
          return;
        }
        if (length > MAX_READ_LEN) {
          addLog("warn", `单次最多读取 ${formatBytes(MAX_READ_LEN)}，请分段读取`);
          return;
        }

        set({ reading: true, progress: 0, result: null, error: null });

        let unlisten: UnlistenFn | null = null;
        try {
          unlisten = await listen<{ read: number; total: number }>(
            "jlink-read-progress",
            (event) => {
              const { read, total } = event.payload;
              set({ progress: total > 0 ? (read / total) * 100 : 0 });
            }
          );

          const result = await readMemory({
            address,
            length,
            output_path: outputPath ?? null,
          });
          set({ result, resultVersion: get().resultVersion + 1, progress: 100 });

          const target = outputPath ? `已保存到 ${outputPath}` : "已载入十六进制视图";
          addLog(
            "success",
            `读取完成: ${formatHex(address, 8)} + ${formatBytes(length)}（${result.elapsed_ms} ms，${target}）`
          );
        } catch (error) {
          const message = String(error);
          set({ error: message });
          addLog("error", `内存读取失败: ${message}`);
        } finally {
          if (unlisten) unlisten();
          set({ reading: false });
        }
      },

      readAndSave: async () => {
        const addedLog = useLogStore.getState().addLog;
        const address = parseHexNumber(get().address);
        const length = parseHexNumber(get().length);
        if (address === null || length === null || length <= 0) {
          addedLog("warn", "请先填写有效的起始地址与读取长度");
          return;
        }

        try {
          const path = await save({
            title: "保存读取结果",
            defaultPath: `jlink_${formatHex(address, 8)}_${formatHex(length, 8)}.bin`,
            filters: [{ name: "二进制文件", extensions: ["bin"] }],
          });
          if (typeof path !== "string") return;
          await get().read(path);
        } catch (error) {
          addedLog("error", `选择保存路径失败: ${error}`);
        }
      },

      clearResult: () => set({ result: null, error: null, progress: 0 }),
    }),
    {
      name: "ota-host-jlink",
      partialize: (state) => ({
        address: state.address,
        length: state.length,
      }),
    }
  )
);
