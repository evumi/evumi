import { HttpError } from "./index";
// The published tracker owns the thresholds; it cannot depend on this private package.
import {
  WEB_VITALS_EVENT_NAME,
  WEB_VITAL_THRESHOLDS,
  rateWebVital,
  type WebVitalName,
  type WebVitalRating,
} from "../../tracker/src/vitals-thresholds";

export { WEB_VITALS_EVENT_NAME, WEB_VITAL_THRESHOLDS, rateWebVital, type WebVitalName, type WebVitalRating };

/** Report order: the three Core Web Vitals, then the two diagnostic load metrics. */
export const webVitalNames = ["LCP", "INP", "CLS", "FCP", "TTFB"] as const satisfies readonly WebVitalName[];
export const coreWebVitals: readonly WebVitalName[] = ["LCP", "INP", "CLS"];

/**
 * Fewer samples than this give no percentile: one or two slow loads would move it.
 * Applied by the analytics process to totals, to every trend bucket and to every ranking row.
 */
export const WEB_VITALS_MIN_SAMPLES = 20;

export const webVitalDimensions = ["page", "device", "browser", "country"] as const;
export type WebVitalDimension = (typeof webVitalDimensions)[number];
/** A stable HTTP resource for each ranking; the route fixes its dimension, like the breakdown cards. */
export const webVitalCardPaths = {
  page: "/reports/web-vitals/pages",
  device: "/reports/web-vitals/devices",
  browser: "/reports/web-vitals/browsers",
  country: "/reports/web-vitals/countries",
} as const satisfies Record<WebVitalDimension, string>;
export const webVitalSorts = ["p75", "samples"] as const;
export type WebVitalSort = (typeof webVitalSorts)[number];

export type WebVitalStat = {
  /** Valid samples in scope; always reported, also when there are too few for a percentile. */
  samples: number;
  /** 75th percentile at three significant digits, in milliseconds (unitless for CLS). Null below minSamples. */
  p75: number | null;
  /** Google's rating of p75. Null below minSamples. */
  rating: WebVitalRating | null;
  good: number;
  needsImprovement: number;
  poor: number;
};
export type WebVitalsReport = {
  minSamples: number;
  /** All five metrics in report order; a metric without samples has samples 0 and p75 null. */
  metrics: (WebVitalStat & { metric: WebVitalName })[];
  /** Only when an interval is requested, and only buckets that contain samples. */
  series: { date: string; metrics: Partial<Record<WebVitalName, { p75: number | null; samples: number }>> }[];
};
export type WebVitalsBreakdownOptions = {
  dimension: WebVitalDimension;
  metric: WebVitalName;
  sort: WebVitalSort;
  direction: "asc" | "desc";
  limit: number;
  offset: number;
  search: string;
};
export type WebVitalsBreakdown = {
  minSamples: number;
  dimension: WebVitalDimension;
  metric: WebVitalName;
  rows: (WebVitalStat & { name: string })[];
  /** Rows matching the search, before pagination. */
  total: number;
  hasMore: boolean;
};

export function validWebVitalName(value: unknown): WebVitalName {
  if (!(webVitalNames as readonly unknown[]).includes(value)) throw new HttpError(400, "Invalid Web Vitals metric");
  return value as WebVitalName;
}

/** Ranking options with their defaults: the worst p75 first, 25 rows. */
export function validWebVitalsBreakdown(input: Record<string, unknown>): WebVitalsBreakdownOptions {
  const { dimension, sort = "p75", direction = "desc", limit = 25, offset = 0, search = "" } = input;
  if (!(webVitalDimensions as readonly unknown[]).includes(dimension)) throw new HttpError(400, "Invalid Web Vitals dimension");
  if (!(webVitalSorts as readonly unknown[]).includes(sort) || (direction !== "asc" && direction !== "desc"))
    throw new HttpError(400, "Invalid Web Vitals sort");
  if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > 100 ||
      !Number.isSafeInteger(offset) || (offset as number) < 0 || (offset as number) > 100000 ||
      typeof search !== "string" || search.length > 2000)
    throw new HttpError(400, "Invalid report search, offset or limit");
  return {
    dimension: dimension as WebVitalDimension, metric: validWebVitalName(input.metric ?? "LCP"),
    sort: sort as WebVitalSort, direction, limit: limit as number, offset: offset as number, search,
  };
}
