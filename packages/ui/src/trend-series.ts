import { hourBucketStart } from "@evumi/shared";
import { scaleLinear } from "@tanstack/charts/scales/linear";
import type { TrendMetric, TrendPoint } from "./index";

export const trendTickCount = 5;

export function trendYScale(data: TrendPoint[], metric: TrendMetric, comparing: boolean, floor?: number) {
  const maximum = Math.max(
    floor ?? (metric === "bounceRate" ? 100 : 2),
    ...data.map(point => Math.max(point[metric] ?? 0, comparing ? point.comparison ?? 0 : 0) * (data.length === 1 ? 1.05 : 1)),
  );
  // Use the same tick count as the axis so its upper tick covers the peak.
  return scaleLinear().domain([0, maximum]).nice(trendTickCount);
}

export function trendLineSegments<T extends { date: string }>(data: T[], currentHour?: number) {
  const last = data.at(-1);
  if (currentHour === undefined || !last || last.date !== String(currentHour)) {
    return { complete: data, current: [] as T[] };
  }
  // Share the preceding point so the dashed segment meets the solid line.
  // Keep missing values intact: they must never become an invented connection.
  return { complete: data.slice(0, -1), current: data.slice(-2) };
}

export function currentTrendHour(interval: string, timezone: string, now = Date.now()) {
  return interval === "hour" ? hourBucketStart(now, timezone) : undefined;
}
