import {
  WEB_VITAL_THRESHOLDS,
  canFilterDimension,
  webVitalDimensions,
  type DashboardFilter,
  type Site,
  type WebVitalDimension,
  type WebVitalName,
  type WebVitalSort,
  type WebVitalStat,
  type WebVitalsReport,
} from "@evumi/shared";
import { seriesPoints, type TimeRange } from "./report-range";

/** A plain number at three significant digits, the precision the report itself has. */
const digits = (value: number) => String(Number(value.toPrecision(3)));

/** p75 as people read it: "850 ms", "2.51 s", and a bare number for unitless CLS. */
export function formatVital(metric: WebVitalName, value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (metric === "CLS") return digits(value);
  return value < 1000 ? `${Math.round(value)} ms` : `${digits(value / 1000)} s`;
}

/** The value axis always reaches the "good" threshold, so a flat fast series does not look dramatic. */
export const vitalAxisFloor = (metric: WebVitalName) => WEB_VITAL_THRESHOLDS[metric][0];

export type VitalShares = { good: number; needsImprovement: number; poor: number };
/**
 * Percentages with one decimal that add up to 100 (largest remainder); null without samples.
 * One decimal keeps a small non-zero share visible: 5 poor loads in 1000 are 0.5%, not 0%.
 */
export function ratingShares(stat: Pick<WebVitalStat, "samples" | "good" | "needsImprovement" | "poor">): VitalShares | null {
  if (!stat.samples) return null;
  const keys = ["good", "needsImprovement", "poor"] as const;
  const exact = keys.map((key) => (stat[key] / stat.samples) * 1000), tenths = exact.map(Math.floor);
  let missing = 1000 - tenths.reduce((sum, value) => sum + value, 0);
  for (const index of exact.map((value, i) => [value - tenths[i]!, i] as const).sort((a, b) => b[0] - a[0] || a[1] - b[1]).map(([, i]) => i)) {
    if (missing-- <= 0) break;
    tenths[index]!++;
  }
  return { good: tenths[0]! / 10, needsImprovement: tenths[1]! / 10, poor: tenths[2]! / 10 };
}

type VitalTrendPoint = {
  date: string; visitors: number | null; pageviews: null; visits: null; viewsPerVisit: null; bounceRate: null; visitDuration: null;
  comparison: number | null; samples: number;
};
/**
 * One metric's p75 series on the dashboard's bucket grid, for the shared TrendChart (which
 * draws the `visitors` field). A bucket without enough samples stays null: a gap, never zero.
 * The comparison period is aligned by position, like the overview chart.
 */
export function vitalTrend(
  metric: WebVitalName, timezone: string,
  current: { series: WebVitalsReport["series"]; range: TimeRange },
  previous?: { series: WebVitalsReport["series"]; range: TimeRange },
): VitalTrendPoint[] {
  const points = ({ series, range }: { series: WebVitalsReport["series"]; range: TimeRange }) => seriesPoints(
    series.map((point) => ({ date: point.date, p75: point.metrics[metric]?.p75 ?? null, samples: point.metrics[metric]?.samples ?? 0 })),
    range, timezone, { p75: null, samples: 0 },
  );
  const compared = previous && points(previous);
  return points(current).map((point, i) => ({
    date: point.date, visitors: point.p75, pageviews: null, visits: null, viewsPerVisit: null, bounceRate: null, visitDuration: null,
    comparison: compared?.[i]?.p75 ?? null, samples: point.samples,
  }));
}

/** Rankings a reader may open: a public page offers only dimensions whose section and names are public. */
export function vitalDimensionsFor(site: Site): WebVitalDimension[] {
  return webVitalDimensions.filter((dimension) => canFilterDimension(site, dimension));
}

/**
 * Goal and event filters select other events, so no Web Vitals sample matches them. The view
 * says so instead of suggesting that the tracker is missing. Saved segments are expanded by
 * the server and are not inspected here.
 */
export function filtersSelectOtherEvents(filters: readonly DashboardFilter[]): boolean {
  return filters.some((filter) => filter.dimension === "goal" || filter.dimension === "event");
}

/** Table header state to the server's order; the default lists the slowest p75 first. */
export function vitalOrder(sorting: readonly { id: string; desc: boolean }[]): { sort: WebVitalSort; direction: "asc" | "desc" } {
  const first = sorting[0];
  return { sort: first?.id === "samples" ? "samples" : "p75", direction: first && !first.desc ? "asc" : "desc" };
}

/**
 * Cache identity of the totals card. Site, dates, bucket size and filters are all part of
 * it, so another selection never shows this one's numbers. The comparison period is the
 * same request for other dates and shares the key.
 */
export function vitalsKey(site: Pick<Site, "id" | "teamId" | "timezone">, range: { start: number; end: number; interval?: TimeRange["interval"] }, filters: readonly DashboardFilter[]) {
  return ["web-vitals", site.teamId, site.id, site.timezone, range.start, range.end, range.interval ?? null, filters] as const;
}

/** Everything that defines one ranking except its page; a table keeps its rows only while this is unchanged. */
export function vitalsRankingId(
  range: { start: number; end: number }, filters: readonly DashboardFilter[],
  ranking: { dimension: WebVitalDimension; metric: WebVitalName; sort: WebVitalSort; direction: "asc" | "desc"; search: string },
) {
  return JSON.stringify([range.start, range.end, filters, ranking.dimension, ranking.metric, ranking.sort, ranking.direction, ranking.search]);
}
export const vitalsRankingKey = (site: Pick<Site, "id" | "teamId">, rankingId: string, offset: number) =>
  ["web-vitals-breakdown", site.teamId, site.id, rankingId, offset] as const;

/** How many more samples a percentile needs; 0 when there are enough. */
export const samplesMissing = (samples: number, minSamples: number) => Math.max(0, minSamples - samples);
