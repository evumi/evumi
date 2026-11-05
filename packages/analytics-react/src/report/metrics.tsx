import { useEvumi } from "../provider";
import type { OverviewMetrics, OverviewSeriesPoint } from "../types";
import { Notice, Skeleton } from "../ui";
import { formatDuration, formatExactNumber, formatNumber, formatPercent } from "./format";

type Tile = {
  id: keyof Omit<OverviewSeriesPoint, "date">;
  label: "metricVisitors" | "metricVisits" | "metricPageviews" | "metricViewsPerVisit" | "metricBounceRate" | "metricVisitDuration";
  value: (m: OverviewMetrics) => number | null;
  display: (value: number | null, locale: string) => string;
};

const viewsPerVisit = (m: OverviewMetrics) =>
  m.pageviews !== null && m.visits ? Math.round((m.pageviews / m.visits) * 100) / 100 : null;

const tiles: Tile[] = [
  { id: "visitors", label: "metricVisitors", value: (m) => m.visitors, display: (v, l) => formatNumber(v, l) },
  { id: "visits", label: "metricVisits", value: (m) => m.visits, display: (v, l) => formatNumber(v, l) },
  { id: "pageviews", label: "metricPageviews", value: (m) => m.pageviews, display: (v, l) => formatNumber(v, l) },
  {
    id: "viewsPerVisit",
    label: "metricViewsPerVisit",
    value: viewsPerVisit,
    display: (v, l) => (v === null ? "—" : formatExactNumber(v, l)),
  },
  { id: "bounceRate", label: "metricBounceRate", value: (m) => m.bounceRate, display: (v) => formatPercent(v) },
  {
    id: "visitDuration",
    label: "metricVisitDuration",
    value: (m) => m.visitDuration,
    display: (v) => formatDuration(v),
  },
];

export function MetricsBar({ current, pending, metric = "visitors", onMetricChange }: { current: OverviewMetrics | undefined; pending: boolean; metric?: Tile["id"]; onMetricChange?: (metric: Tile["id"]) => void }) {
  const { messages, locale } = useEvumi();
  if (!current) return pending ? <Skeleton className="ev:h-20" /> : <Notice>{messages.noData}</Notice>;
  return (
    <div className="evumi-metrics">
      {tiles.map((tile) => {
        const value = tile.value(current);
        return (
          <button key={tile.id} type="button" className="evumi-metric" aria-pressed={metric === tile.id} onClick={() => onMetricChange?.(tile.id)}>
            <span className="ev:text-xs ev:font-medium ev:text-[var(--evumi-muted-foreground)]">{messages[tile.label]}</span>
            <strong
              className="ev:text-xl ev:font-semibold ev:tabular-nums ev:sm:text-2xl"
              title={tile.id === "visitors" || tile.id === "pageviews" ? formatExactNumber(value, locale) : undefined}
            >
              {tile.display(value, locale)}
            </strong>
          </button>
        );
      })}
    </div>
  );
}
