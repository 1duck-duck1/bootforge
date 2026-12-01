import { useEffect } from "react";
import { AlertTriangle, Plug, PlugZap, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { Tooltip } from "@/components/ui/tooltip";
import { useSerialStore } from "@/stores/serialStore";
import { useSerialOtaStore } from "@/stores/serialOtaStore";

const BAUD_RATES = [115200, 230400, 460800, 921600];

/** OTA 右侧栏：串口连接配置。 */
export function OtaSidebar() {
  const ports = useSerialStore((s) => s.ports);
  const form = useSerialStore((s) => s.form);
  const setForm = useSerialStore((s) => s.setForm);
  const connected = useSerialStore((s) => s.connected);
  const error = useSerialStore((s) => s.error);
  const connect = useSerialStore((s) => s.connect);
  const disconnect = useSerialStore((s) => s.disconnect);
  const refreshPorts = useSerialStore((s) => s.refreshPorts);

  const running = useSerialOtaStore((s) => s.running);

  // 端口热插拔：未连接且没有 OTA 任务时每 2s 刷新
  useEffect(() => {
    void refreshPorts();
    const timer = window.setInterval(() => {
      if (!useSerialStore.getState().connected && !useSerialOtaStore.getState().running) {
        void refreshPorts();
      }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [refreshPorts]);

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-3">
      <div className="flex items-center gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          串口连接
        </h2>
        <Tooltip label="重新枚举串口">
          <Button
            variant="ghost"
            size="icon"
            className="ml-auto h-7 w-7"
            disabled={running}
            onClick={() => void refreshPorts()}
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
        </Tooltip>
      </div>

      <label className="flex flex-col gap-1 text-xs">
        <span className="text-muted-foreground">端口</span>
        <Select
          value={form.port}
          onChange={(event) => setForm({ port: event.target.value })}
          disabled={connected || running}
        >
          {ports.length === 0 && <option value="">（未检测到串口）</option>}
          {ports.map((port) => (
            <option key={port.name} value={port.name}>
              {port.name}
              {port.description ? ` - ${port.description}` : ""}
            </option>
          ))}
        </Select>
      </label>

      <label className="flex flex-col gap-1 text-xs">
        <span className="text-muted-foreground">波特率</span>
        <Select
          value={String(form.baudRate)}
          onChange={(event) => setForm({ baudRate: Number(event.target.value) })}
          disabled={connected || running}
        >
          {BAUD_RATES.map((rate) => (
            <option key={rate} value={rate}>
              {rate}
            </option>
          ))}
        </Select>
      </label>

      {!connected && form.baudRate !== 115200 && (
        <p className="flex items-start gap-1 text-[10px] leading-snug text-warning">
          <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
          Boot 与 App 串口固定 115200，其他波特率无法完成 OTA。
        </p>
      )}

      {connected ? (
        <Button variant="destructive" disabled={running} onClick={() => void disconnect()}>
          <PlugZap className="h-4 w-4" />
          断开
        </Button>
      ) : (
        <Button disabled={!form.port || running} onClick={() => void connect()}>
          <Plug className="h-4 w-4" />
          连接
        </Button>
      )}

      {error && (
        <p className="rounded-lg border border-destructive/40 bg-destructive/10 p-2 text-[11px] text-destructive">
          {error}
        </p>
      )}

      <div className="mt-auto rounded-lg bg-muted/60 p-2.5 text-[11px] leading-relaxed text-muted-foreground">
        <p className="mb-1 font-semibold text-foreground">小贴士</p>
        <p>升级过程中串口会切换给 Boot 使用，请保持连接，不要拔插。</p>
        <p className="mt-1">开始 OTA 时会自动连接当前选择的端口。</p>
      </div>
    </div>
  );
}
