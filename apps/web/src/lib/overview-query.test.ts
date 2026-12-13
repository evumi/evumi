import { expect, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { OverviewCard, OverviewMetrics, Site } from "@evumi/shared";
import { ApiError } from "./api";
import { eagerComparisonRange, overviewCardData, overviewComparisonQueryOptions, overviewComparisonRawQueryOptions, overviewCurrentQueryOptions, type OverviewComparisonData, type OverviewCurrentData } from "./overview-query";
import { reportRefreshWindow, siteReportQuery, type ReportScope } from "./report-query";
import { reportRange, type DateSelection } from "./report-range";

const now = Date.parse("2026-10-22T04:00:00Z");
const selection: DateSelection = { period: "today" };
const site = { id: "site", teamId: "team", timezone: "Asia/Shanghai" } as Site;
const scope: ReportScope = {
  site, ...reportRange(selection, now, site.timezone), filters: [], includeImported: true,
  refreshAt: now, refreshWindow: reportRefreshWindow(selection, now, site.timezone),
};
const card: OverviewCard = {
  visitors: 12, visits: 15, pageviews: 24, events: 24, bounceRate: 20, visitDuration: 30,
  series: [{ date: String(scope.start), visitors: 12, visits: 15, pageviews: 24, viewsPerVisit: 1.6, bounceRate: 20, visitDuration: 30 }],
  firstEvent: scope.start, watermark: now - 1000, rawOnly: true,
  history: { included: [], excluded: [], unavailableMetrics: [], dailyAggregates: false, groupedVisitors: false },
};
const metrics: OverviewMetrics = {
  visitors: card.visitors, visits: card.visits, pageviews: card.pageviews, events: card.events,
  bounceRate: card.bounceRate, visitDuration: card.visitDuration, history: card.history, rawOnly: card.rawOnly,
};
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test("current metrics and curve are ready while comparison remains pending and blocks another refresh", async () => {
  const cache = client(), pending = deferred<OverviewCard>();
  const currentOptions = overviewCurrentQueryOptions(cache, scope, selection, async () => card);
  const current = new QueryObserver<OverviewCurrentData>(cache, currentOptions);
  const stopCurrent = current.subscribe(() => {});
  await current.refetch();
  const snapshot = current.getCurrentResult().data!;
  let calls = 0;
  const comparison = new QueryObserver<OverviewComparisonData>(cache, overviewComparisonQueryOptions(scope, selection, snapshot, true, () => { calls++; return pending.promise; }));
  const stopComparison = comparison.subscribe(() => {});
  expect(current.getCurrentResult()).toMatchObject({ isPending: false, isFetching: false });
  expect(comparison.getCurrentResult()).toMatchObject({ isPending: true, isFetching: true });
  expect(overviewCardData(snapshot, comparison.getCurrentResult().data, selection, site.timezone)).toMatchObject({ visitors: 12, series: card.series, previous: undefined, comparisonFailed: false });
  expect(cache.isFetching({ predicate: siteReportQuery(site) })).toBe(1);
  const done = comparison.refetch();
  pending.resolve({ ...card, visitors: 10 });
  await done;
  expect(overviewCardData(snapshot, comparison.getCurrentResult().data, selection, site.timezone).previous?.visitors).toBe(10);
  expect(calls).toBe(1);
  expect(cache.isFetching({ predicate: siteReportQuery(site) })).toBe(0);
  stopCurrent(); stopComparison(); cache.clear();
});

test("a failed comparison preserves current data, while authorization errors remain errors", async () => {
  const cache = client();
  const current = await cache.fetchQuery(overviewCurrentQueryOptions(cache, scope, selection, async () => card));
  const failed = await overviewComparisonQueryOptions(scope, selection, current, true, async () => { throw new ApiError(503, "Busy"); }).queryFn();
  expect(overviewCardData(current, failed, selection, site.timezone)).toMatchObject({ visitors: 12, series: card.series, previous: undefined, comparisonFailed: true });
  for (const status of [401, 403]) {
    const error = new ApiError(status, "Access denied");
    await expect(overviewComparisonQueryOptions(scope, selection, current, true, async () => { throw error; }).queryFn()).rejects.toBe(error);
  }
  cache.clear();
});

test("default comparison requests only metrics and never requeries or coarsens the current curve", async () => {
  const cache = client();
  const current = await cache.fetchQuery(overviewCurrentQueryOptions(cache, scope, selection, async () => card));
  const bodies: unknown[] = [];
  const comparison = await overviewComparisonQueryOptions(scope, selection, current, true, async (path, body) => {
    expect(path).toBe(`/api/sites/${site.id}/reports/metrics`);
    bodies.push(body); return metrics;
  }).queryFn();
  const data = overviewCardData(current, comparison, selection, site.timezone);
  expect(bodies).toHaveLength(1);
  expect(data.range.interval).toBe("hour");
  expect(data.series).toEqual(card.series);
  expect(data.previous).toEqual(metrics);
  expect(data.previous).not.toHaveProperty("series");
  cache.clear();
});

test("explicit comparison aligns imported daily curves after current data is already available", async () => {
  const cache = client(), pending = deferred<OverviewCard>();
  const selected: DateSelection = { ...selection, comparison: "previous_period" };
  const current = await cache.fetchQuery(overviewCurrentQueryOptions(cache, scope, selected, async () => card));
  const bodies: Array<{ start: number; end: number; interval?: string }> = [];
  const requestedAlignment = deferred<void>();
  const options = overviewComparisonQueryOptions(scope, selected, current, true, async (path, body) => {
    expect(path).toBe(`/api/sites/${site.id}/reports/overview`);
    bodies.push(body);
    if (bodies.length === 1) return { ...card, seriesInterval: "day" };
    requestedAlignment.resolve();
    return pending.promise;
  });
  const comparison = new QueryObserver<OverviewComparisonData>(cache, options);
  const stop = comparison.subscribe(() => {});
  const done = comparison.refetch();
  await requestedAlignment.promise;
  expect(overviewCardData(current, comparison.getCurrentResult().data, selected, site.timezone)).toMatchObject({ visitors: 12, range: { interval: "hour" } });
  expect(bodies[1]).toMatchObject({ start: current.range.start, end: current.range.end, interval: "day" });
  pending.resolve({ ...card, series: [{ ...card.series[0]!, date: "2026-10-22" }] });
  await done;
  expect(overviewCardData(current, comparison.getCurrentResult().data, selected, site.timezone)).toMatchObject({ range: { interval: "day" }, compare: { interval: "day" }, previous: { seriesInterval: "day" } });
  stop(); cache.clear();
});

test("refresh keeps the previous complete pair and never pairs a new current cutoff with old comparison data", async () => {
  const cache = client();
  const historical = { ...scope, refreshAt: 1 };
  const first = await cache.fetchQuery(overviewCurrentQueryOptions(cache, historical, selection, async () => card));
  const compared = await cache.fetchQuery(overviewComparisonQueryOptions(historical, selection, first, true, async () => ({ ...card, visitors: 10 })));
  const pending = deferred<OverviewCard>();
  const refreshed = { ...historical, refreshAt: 2 };
  const next = new QueryObserver<OverviewCurrentData>(cache, overviewCurrentQueryOptions(cache, refreshed, selection, () => pending.promise));
  const stop = next.subscribe(() => {});
  expect(next.getCurrentResult()).toMatchObject({ data: first, isPlaceholderData: true });
  let staleCalls = 0;
  const retainedOptions = overviewComparisonQueryOptions(refreshed, selection, next.getCurrentResult().data, !next.getCurrentResult().isPlaceholderData, async () => { staleCalls++; return card; });
  const retained = new QueryObserver<OverviewComparisonData>(cache, retainedOptions);
  const stopRetained = retained.subscribe(() => {});
  expect(retainedOptions.enabled).toBe(false);
  expect(retained.getCurrentResult().data).toEqual(compared);
  expect(overviewCardData(first, retained.getCurrentResult().data, selection, site.timezone).previous?.visitors).toBe(10);
  const done = next.refetch();
  pending.resolve({ ...card, visitors: 13 });
  await done;
  const latest = next.getCurrentResult().data!;
  expect(latest.snapshot).not.toBe(first.snapshot);
  // Deltas and the comparison curve must not blink out on every automatic refresh.
  expect(overviewCardData(latest, compared, selection, site.timezone)).toMatchObject({ visitors: 12, previous: { visitors: 10 }, snapshot: first.snapshot });
  const nextComparison = deferred<OverviewCard>();
  const latestOptions = overviewComparisonQueryOptions(refreshed, selection, latest, true, () => nextComparison.promise);
  expect(latestOptions.queryKey).not.toEqual(retainedOptions.queryKey);
  expect(cache.getQueryData(latestOptions.queryKey)).toBeUndefined();
  retained.setOptions(latestOptions);
  expect(retained.getCurrentResult()).toMatchObject({ isPlaceholderData: true, isFetching: true });
  expect(overviewCardData(latest, retained.getCurrentResult().data, selection, site.timezone)).toMatchObject({ visitors: 12, previous: { visitors: 10 } });
  const settled = retained.refetch();
  nextComparison.resolve({ ...card, visitors: 11 });
  await settled;
  expect(overviewCardData(latest, retained.getCurrentResult().data, selection, site.timezone)).toMatchObject({ visitors: 13, previous: { visitors: 11 }, snapshot: latest.snapshot });
  expect(staleCalls).toBe(0);
  stop(); stopRetained(); cache.clear();
});

test("a same-key refetch gets a new response version so old aligned data cannot overwrite fresh metrics", async () => {
  const cache = client(), pending = deferred<OverviewCard>();
  const selected: DateSelection = { ...selection, comparison: "previous_period" };
  const firstOptions = overviewCurrentQueryOptions(cache, scope, selected, async () => card);
  const first = await cache.fetchQuery(firstOptions);
  let comparisonCalls = 0;
  const compareRequest = async () => { comparisonCalls++; return { ...card, seriesInterval: "day" as const }; };
  const firstComparisonOptions = overviewComparisonQueryOptions(scope, selected, first, true, compareRequest);
  const compared = await cache.fetchQuery(firstComparisonOptions);
  expect(compared.alignedCurrent?.visitors).toBe(12);
  const comparison = new QueryObserver<OverviewComparisonData>(cache, firstComparisonOptions);
  const stopComparison = comparison.subscribe(() => {});
  const nextOptions = overviewCurrentQueryOptions(cache, scope, selected, () => pending.promise);
  expect(nextOptions.queryKey).toEqual(firstOptions.queryKey);
  const current = new QueryObserver<OverviewCurrentData>(cache, { ...nextOptions, enabled: false });
  const stopCurrent = current.subscribe(() => {});
  const done = current.refetch();
  expect(overviewCardData(current.getCurrentResult().data!, compared, selected, site.timezone).range.interval).toBe("day");
  cache.getQueryCache().onFocus();
  cache.getQueryCache().onOnline();
  expect(comparisonCalls).toBe(2);
  pending.resolve({ ...card, visitors: 13 });
  await done;
  const latest = current.getCurrentResult().data!;
  expect(latest.snapshot).not.toBe(first.snapshot);
  // The retained aligned pair is shown whole, never as fresh metrics on an old daily curve.
  expect(overviewCardData(latest, compared, selected, site.timezone)).toMatchObject({ visitors: 12, snapshot: first.snapshot, range: { interval: "day" } });
  comparison.setOptions(overviewComparisonQueryOptions(scope, selected, latest, true, compareRequest));
  await comparison.refetch();
  expect(comparisonCalls).toBe(4);
  stopCurrent(); stopComparison(); cache.clear();
});

test("all-time derives its chart and explicit comparison from firstEvent; realtime has no comparison", async () => {
  const cache = client();
  const selected: DateSelection = { period: "all" };
  const allScope = { ...scope, ...reportRange(selected, now, site.timezone) };
  const firstEvent = now - 400 * 86400000;
  const current = await cache.fetchQuery(overviewCurrentQueryOptions(cache, allScope, selected, async (_path, body) => {
    expect(body.start).toBe(0); return { ...card, firstEvent };
  }));
  expect(current.range.start).toBe(firstEvent);
  expect(overviewComparisonQueryOptions(allScope, selected, current).enabled).toBe(false);
  const explicit = { ...selected, comparison: "previous_period" as const };
  const options = overviewComparisonQueryOptions(allScope, explicit, current, true, async (_path, body) => {
    expect(body.end).toBeLessThanOrEqual(firstEvent + 86400000);
    expect(body.interval).toBe("month");
    return card;
  });
  expect(options.enabled).toBe(true);
  await options.queryFn();
  expect(overviewComparisonQueryOptions(scope, { period: "realtime", comparison: "previous_period" }, current).enabled).toBe(false);
  cache.clear();
});

test("comparison identities follow site, timezone, filters, imports and date selection", async () => {
  const cache = client();
  const original = await cache.fetchQuery(overviewCurrentQueryOptions(cache, scope, selection, async () => card));
  const key = overviewComparisonQueryOptions(scope, selection, original).queryKey;
  const changes: Partial<ReportScope>[] = [
    { site: { ...site, id: "other" } }, { site: { ...site, teamId: "other" } },
    { site: { ...site, timezone: "UTC" } }, { includeImported: false },
    { filters: [{ dimension: "source", operator: "is", values: ["Google"] }] },
    { refreshWindow: reportRefreshWindow(selection, now + 86400000, site.timezone) },
  ];
  for (const change of changes) {
    const changed = { ...scope, ...change };
    const current = await cache.fetchQuery(overviewCurrentQueryOptions(cache, changed, selection, async () => card));
    expect(overviewComparisonQueryOptions(changed, selection, current).queryKey).not.toEqual(key);
  }
  const selected: DateSelection = { ...selection, comparison: "previous_year" };
  const current = await cache.fetchQuery(overviewCurrentQueryOptions(cache, scope, selected, async () => card));
  expect(overviewComparisonQueryOptions(scope, selected, current).queryKey).not.toEqual(key);
  cache.clear();
});

test("a different report never reuses a retained comparison pair", async () => {
  const cache = client();
  const first = await cache.fetchQuery(overviewCurrentQueryOptions(cache, scope, selection, async () => card));
  const compared = await cache.fetchQuery(overviewComparisonQueryOptions(scope, selection, first, true, async () => ({ ...card, visitors: 10 })));
  const filtered = { ...scope, filters: [{ dimension: "source" as const, operator: "is" as const, values: ["Google"] }] };
  const current = await cache.fetchQuery(overviewCurrentQueryOptions(cache, filtered, selection, async () => ({ ...card, visitors: 3 })));
  const options = overviewComparisonQueryOptions(filtered, selection, current, false);
  expect(options.placeholderData(compared)).toBeUndefined();
  expect(overviewCardData(current, compared, selection, site.timezone)).toMatchObject({ visitors: 3, previous: undefined });
  cache.clear();
});

test("eager parallel comparison reuses the prefetched metrics request without a second round-trip", async () => {
  const cache = client();
  const eager = eagerComparisonRange(scope, selection);
  expect(eager).toBeDefined();
  expect(eagerComparisonRange(scope, { period: "all" })).toBeUndefined();
  expect(eagerComparisonRange(scope, { period: "realtime" })).toBeUndefined();
  let calls = 0;
  const req = async (_path: string, body: ReturnType<typeof import("./report-query").reportBody>) => {
    calls++;
    expect(body.interval).toBeUndefined();
    return metrics;
  };
  // Fire comparison metrics in parallel before current overview settles (even when overview narrows to daily)
  const prefetched = cache.fetchQuery(overviewComparisonRawQueryOptions(scope, selection, eager, true, req));
  const current = await cache.fetchQuery(overviewCurrentQueryOptions(cache, scope, selection, async () => ({ ...card, seriesInterval: "day" })));
  await prefetched;
  const compared = await cache.fetchQuery(overviewComparisonQueryOptions(scope, selection, current, true, req, cache));
  expect(calls).toBe(1);
  expect(compared.previous).toEqual(metrics);

  // Manual refresh on a fixed historical window bumps refreshAt and MUST refetch comparison
  const fixedSelection: DateSelection = { period: "yesterday" };
  const fixedRange = reportRange(fixedSelection, now, site.timezone);
  const fixedScope1: ReportScope = { ...scope, ...fixedRange, refreshAt: now };
  const fixedScope2: ReportScope = { ...scope, ...fixedRange, refreshAt: now + 2000 };
  let fixedCalls = 0;
  const fixedReq = async () => ({ ...metrics, visitors: ++fixedCalls * 10 });
  const c1 = await cache.fetchQuery(overviewCurrentQueryOptions(cache, fixedScope1, fixedSelection, async () => card));
  const comp1 = await cache.fetchQuery(overviewComparisonQueryOptions(fixedScope1, fixedSelection, c1, true, fixedReq, cache));
  expect(comp1.previous?.visitors).toBe(10);
  const c2 = await cache.fetchQuery(overviewCurrentQueryOptions(cache, fixedScope2, fixedSelection, async () => card));
  const comp2 = await cache.fetchQuery(overviewComparisonQueryOptions(fixedScope2, fixedSelection, c2, true, fixedReq, cache));
  expect(comp2.previous?.visitors).toBe(20);
  expect(fixedCalls).toBe(2);
  cache.clear();
});
