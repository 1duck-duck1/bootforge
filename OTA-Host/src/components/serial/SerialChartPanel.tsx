import { useSerialChartStore } from "@/stores/serialChartStore";
import { useSerialStore } from "@/stores/serialStore";
import { TelemetryChartPanel } from "@/components/charts/TelemetryChartPanel";

export function SerialChartPanel() {
  const running = useSerialStore((s) => s.running);

  return (
    <TelemetryChartPanel
      store={useSerialChartStore}
      title="串口图表"
      source="串口"
      exportPrefix="serial-chart"
      live={running}
    />
  );
}
