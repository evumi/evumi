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

/** Standard weights matching Sentry Web Vitals / Lighthouse RUM scoring. */
const VITAL_WEIGHTS: Record<WebVitalName, number> = {
  LCP: 0.3,
  INP: 0.3,
  CLS: 0.15,
  FCP: 0.15,
  TTFB: 0.1,
};

/** Complementary error function approximation (Abramowitz & Stegun 7.1.26, max error 1.5e-7). */
function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const poly = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  return sign * (1 - poly * Math.exp(-a * a));
}

/**
 * Standard log-normal Web Vitals score (0–100) anchored at the metric's official thresholds:
 * good threshold -> 90, poor threshold -> 50.
 */
export function vitalScore(metric: WebVitalName, value: number | null): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  if (value <= 0) return 100;
  const [good, poor] = WEB_VITAL_THRESHOLDS[metric];
  const median = poor;
  // Standard normal z for 0.90 is ~1.2815515655; log-normal sigma from P(X <= good) = 0.10.
  const sigma = Math.abs(Math.log(good / median)) / (Math.SQRT2 * 0.9061938024368232);
  if (!Number.isFinite(sigma) || sigma <= 0) return 100;
  const z = (Math.log(value) - Math.log(median)) / (sigma * Math.SQRT2);
  const cdf = 0.5 * (1 - erf(z));
  return Math.max(0, Math.min(100, Math.round(cdf * 100)));
}

/** Weighted composite performance score (0–100) over all metrics that reached the sample minimum. */
export function overallPerformanceScore(
  metrics: readonly (WebVitalStat & { metric: WebVitalName })[],
): { score: number; rating: "good" | "needs-improvement" | "poor"; measuredCount: number } | null {
  let weighted = 0;
  let totalWeight = 0;
  let measuredCount = 0;
  for (const item of metrics) {
    const score = vitalScore(item.metric, item.p75);
    if (score === null) continue;
    const w = VITAL_WEIGHTS[item.metric];
    weighted += score * w;
    totalWeight += w;
    measuredCount++;
  }
  if (!measuredCount || totalWeight <= 0) return null;
  const score = Math.round(weighted / totalWeight);
  const rating = score >= 90 ? "good" : score >= 50 ? "needs-improvement" : "poor";
  return { score, rating, measuredCount };
}

/** Core Web Vitals (LCP, INP, CLS) pass summary from real measured p75 values. */
export function coreWebVitalsAssessment(
  metrics: readonly (WebVitalStat & { metric: WebVitalName })[],
): { passed: number; measured: number; total: number; status: "good" | "needs-improvement" | "poor" | "collecting" } {
  const core = metrics.filter((item) => item.metric === "LCP" || item.metric === "INP" || item.metric === "CLS");
  const measured = core.filter((item) => item.rating !== null);
  const passed = measured.filter((item) => item.rating === "good").length;
  const hasPoor = measured.some((item) => item.rating === "poor");
  const hasNeeds = measured.some((item) => item.rating === "needs-improvement");
  if (!measured.length) return { passed: 0, measured: 0, total: 3, status: "collecting" };
  if (measured.length === 3 && passed === 3) return { passed, measured: 3, total: 3, status: "good" };
  if (hasPoor) return { passed, measured: measured.length, total: 3, status: "poor" };
  if (hasNeeds) return { passed, measured: measured.length, total: 3, status: "needs-improvement" };
  return { passed, measured: measured.length, total: 3, status: "collecting" };
}
