import type { OverviewSeriesPoint, ReportInterval } from "../types";

// The agent can serialize calendar buckets as ISO timestamps; the shared chart
// expects calendar dates for daily/monthly buckets and epoch milliseconds for hours.
export function chartSeries(series: OverviewSeriesPoint[], interval: ReportInterval): OverviewSeriesPoint[] {
  return series.map((point) => {
    const date = point.date;
    if (/^\d+$/.test(date)) return point;
    if (interval === "hour" || interval === "minute") {
      const instant = Date.parse(date);
      return Number.isFinite(instant) ? { ...point, date: String(instant) } : point;
    }
    const calendar = /^(\d{4}-\d{2}-\d{2})(?:T.*)?$/.exec(date);
    return calendar ? { ...point, date: calendar[1]! } : point;
  });
}
