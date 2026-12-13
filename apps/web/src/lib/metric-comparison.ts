import { comparisonRange, type DateSelection, type TimeRange } from "./report-range";

/** Default metric deltas do not require enabling the comparison chart. */
export function metricComparisonRange(
  selection: DateSelection,
  range: TimeRange,
  timezone: string,
  now?: number,
) {
  if (selection.period === "realtime" || (selection.period === "all" && !selection.comparison)) return;
  return comparisonRange(
    { ...selection, comparison: selection.comparison ?? "previous_period" },
    range,
    timezone,
    now,
  );
}

/** Plausible's bounce-rate change is a percentage-point difference. */
export function metricChange(
  current: number | null | undefined,
  previous: number | null | undefined,
  bounceRate = false,
) {
  if (current == null || previous == null || !Number.isFinite(current) || !Number.isFinite(previous)) return null;
  if (bounceRate) return previous > 0 ? Math.round((current - previous) * 10) / 10 : null;
  if (previous === 0) return current > 0 ? 100 : 0;
  return Math.round((current - previous) / previous * 100);
}
