import { hashKey, type QueryClient } from "@tanstack/react-query";
import type { OverviewCard, OverviewMetrics } from "@evumi/shared";
import { api, ApiError } from "./api";
import { metricComparisonRange } from "./metric-comparison";
import { reportBody, reportQueryOptions, type ReportScope } from "./report-query";
import type { DateSelection, TimeRange } from "./report-range";

export type OverviewCurrentData = OverviewCard & {
  range: TimeRange;
  /** Report identity without its cutoff: the same date, filters and comparison mode. */
  identity: string;
  /** Exact request and successful response version, including same-key refetches. */
  snapshot: string;
};

export type OverviewComparisonData = {
  /** The current snapshot this comparison was computed against. */
  current: OverviewCurrentData;
  compare: TimeRange;
  previous?: OverviewMetrics | OverviewCard;
  alignedCurrent?: OverviewCard;
  range?: TimeRange;
  comparisonFailed: boolean;
};

export type OverviewCardData = OverviewCurrentData & {
  previous: OverviewMetrics | OverviewCard | undefined;
  compare: TimeRange | undefined;
  comparisonFailed: boolean;
};

type OverviewRequest = (path: string, body: ReturnType<typeof reportBody>, signal?: AbortSignal) => Promise<OverviewCard>;
const requestOverview: OverviewRequest = (path, body, signal) => api<OverviewCard>(path, body, undefined, signal);
type ComparisonRequest = (path: string, body: ReturnType<typeof reportBody>, signal?: AbortSignal) => Promise<OverviewMetrics | OverviewCard>;
const requestComparison: ComparisonRequest = (path, body, signal) => api<OverviewMetrics | OverviewCard>(path, body, undefined, signal);
let responseVersion = 0;

/** Publish the current metrics and curve as soon as their own request completes. */
export function overviewCurrentQueryOptions(
  client: QueryClient,
  scope: ReportScope,
  selection: DateSelection,
  request: OverviewRequest = requestOverview,
) {
  const options = reportQueryOptions<OverviewCurrentData>(client, scope, "overview-card", [selection]);
  return {
    ...options,
    queryFn: async ({ signal }: { signal?: AbortSignal } = {}): Promise<OverviewCurrentData> => {
      const data = await request(`/api/sites/${scope.site.id}/reports/overview`, reportBody(scope), signal);
      const range: TimeRange = { start: scope.start, end: scope.end, interval: data.seriesInterval ?? scope.interval ?? "day" };
      if (selection.period === "all") range.start = data.firstEvent ?? range.end - 86400000;
      return { ...data, range, identity: hashKey(options.queryKey.slice(0, 4)), snapshot: hashKey([options.queryKey, ++responseVersion]) };
    },
  };
}

/** Deterministic comparison range before overview returns (undefined for "all" / "realtime"). */
export function eagerComparisonRange(
  scope: ReportScope,
  selection: DateSelection,
): TimeRange | undefined {
  if (selection.period === "all" || selection.period === "realtime") return undefined;
  return metricComparisonRange(
    selection,
    { start: scope.start, end: scope.end, interval: scope.interval ?? "day" },
    scope.site.timezone,
    scope.refreshAt,
  );
}

/** Raw HTTP query for comparison metrics/overview; shared by eager parallel prefetch and snapshot pairing. */
export function overviewComparisonRawQueryOptions(
  scope: ReportScope,
  selection: DateSelection,
  compare: TimeRange | undefined,
  enabled = true,
  request: ComparisonRequest = requestComparison,
) {
  const path = `/api/sites/${scope.site.id}/reports/${selection.comparison ? "overview" : "metrics"}`;
  const body = compare
    ? reportBody({
        ...scope,
        ...compare,
        // /reports/metrics returns totals only (no series), so omitting interval lets
        // eager prefetch share the cache even if overview returns a coarser seriesInterval.
        interval: selection.comparison ? compare.interval : undefined,
      })
    : undefined;
  return {
    queryKey: [
      "overview-comparison-raw",
      scope.site.teamId,
      scope.site.id,
      path,
      body ? hashKey([body]) : null,
      scope.refreshAt ?? null,
    ] as const,
    staleTime: 15_000,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    enabled: enabled && !!compare && !!body,
    queryFn: ({ signal }: { signal?: AbortSignal } = {}) => {
      if (!body) throw new Error("No overview comparison range");
      return request(path, body, signal);
    },
  };
}

/** Comparison work never gates the current card or borrows a different cutoff's result. */
export function overviewComparisonQueryOptions(
  scope: ReportScope,
  selection: DateSelection,
  current: OverviewCurrentData | undefined,
  enabled = true,
  request: ComparisonRequest = requestComparison,
  client?: QueryClient,
) {
  const comparison = current && metricComparisonRange(selection, current.range, scope.site.timezone, scope.refreshAt);
  return {
    queryKey: ["overview-comparison", scope.site.teamId, scope.site.id, current?.identity ?? null, current?.snapshot ?? null] as const,
    // Current data owns refresh/focus/reconnect. A new successful response always
    // creates a new comparison key; never requery an obsolete snapshot on focus.
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: false,
    // A refresh of the same report keeps its last complete pair until the new
    // comparison settles; overviewCardData then shows that pair, not a mix.
    placeholderData: (previous?: OverviewComparisonData) => previous?.current.identity === current?.identity ? previous : undefined,
    // A retained current snapshot keeps its existing comparison, but must not start
    // a request with the new refresh's filters/cutoff until current data arrives.
    enabled: enabled && !!comparison,
    queryFn: async ({ signal }: { signal?: AbortSignal } = {}): Promise<OverviewComparisonData> => {
      if (!current || !comparison) throw new Error("No overview comparison range");
      let compare = { ...comparison, interval: current.range.interval };
      try {
        let previous: OverviewMetrics | OverviewCard;
        if (client) {
          if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
          const rawOpts = overviewComparisonRawQueryOptions(scope, selection, compare, true, request);
          const onAbort = () => { void client.cancelQueries({ queryKey: rawOpts.queryKey }); };
          signal?.addEventListener("abort", onAbort, { once: true });
          try {
            previous = await client.fetchQuery<OverviewMetrics | OverviewCard>(rawOpts);
          } finally {
            signal?.removeEventListener("abort", onAbort);
          }
          if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        } else {
          previous = await request(
            `/api/sites/${scope.site.id}/reports/${selection.comparison ? "overview" : "metrics"}`,
            reportBody({ ...scope, ...compare, interval: selection.comparison ? compare.interval : undefined }),
            signal,
          );
        }
        let alignedCurrent: OverviewCard | undefined;
        let range: TimeRange | undefined;
        const seriesInterval = "seriesInterval" in previous ? (previous as OverviewCard).seriesInterval : undefined;
        if (seriesInterval) compare = { ...compare, interval: seriesInterval };
        // Only two visible curves need matching buckets. Default metric deltas
        // must not requery or coarsen an otherwise valid current hourly curve.
        if (selection.comparison && compare.interval !== current.range.interval) {
          range = { ...current.range, interval: compare.interval };
          const aligned = await request(`/api/sites/${scope.site.id}/reports/overview`, reportBody({ ...scope, ...range }), signal);
          if (!("series" in aligned)) throw new Error("Overview trend is unavailable");
          alignedCurrent = aligned;
        }
        return { current, previous, compare, alignedCurrent, range, comparisonFailed: false };
      } catch (error) {
        if (signal?.aborted || (error instanceof ApiError && [401, 403].includes(error.status))) throw error;
        return { current, compare, comparisonFailed: true };
      }
    },
  };
}

export function overviewCardData(
  current: OverviewCurrentData,
  comparison: OverviewComparisonData | undefined,
  selection: DateSelection,
  timezone: string,
): OverviewCardData {
  // First loads and new selections render current data alone. A refresh of the
  // same report keeps the previous complete pair until its comparison settles.
  const matching = comparison?.current.identity === current.identity ? comparison : undefined;
  if (matching) current = matching.current;
  return {
    ...current,
    ...matching?.alignedCurrent,
    range: matching?.range ?? current.range,
    previous: matching?.previous,
    compare: matching?.compare ?? metricComparisonRange(selection, current.range, timezone),
    comparisonFailed: matching?.comparisonFailed ?? false,
  };
}
