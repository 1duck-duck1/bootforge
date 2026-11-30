import { useRttChartStore } from "@/stores/rttChartStore";
import { useRttStore } from "@/stores/rttStore";
import { TelemetryChartPanel } from "@/components/charts/TelemetryChartPanel";

export function RttChartPanel() {
  const running = useRttStore((s) => s.running);

  return (
    <TelemetryChartPanel
      store={useRttChartStore}
      title="RTT 图表"
      source="RTT"
      exportPrefix="rtt-chart"
      live={running}
    />
  );
}
