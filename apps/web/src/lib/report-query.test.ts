import { expect, test } from "bun:test";
import { focusManager, onlineManager, QueryClient, QueryObserver, QueriesObserver } from "@tanstack/react-query";
import { onReportResume, reportBody, reportQueryOptions, reportRefreshWindow, siteReportQuery, type ReportScope } from "./report-query";
import type { Site } from "@evumi/shared";
const now = Date.parse("2026-10-16T01:00:00Z");
const scope: ReportScope = {
  site: { id: "one", teamId: "team", timezone: "Asia/Shanghai" } as Site,
  start: now - 3600000, end: now, filters: [], includeImported: true, interval: "hour",
  refreshWindow: reportRefreshWindow({ period: "today" }, now, "Asia/Shanghai"),
};
const payload = { rows: [{ name: "China", visitors: 12 }] };

test("advancing the report cutoff retains rows while fetching, then replaces them", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const previous = reportQueryOptions<typeof payload>(client, scope, "report", ["country", 9]);
  client.setQueryData(previous.queryKey, payload);
  let finish!: (value: typeof payload) => void;
  const request = new Promise<typeof payload>(resolve => { finish = resolve; });
  const next = reportQueryOptions<typeof payload>(client, { ...scope, end: now + 30000 }, "report", ["country", 9]);
  const observer = new QueryObserver<typeof payload>(client, { ...next, queryFn: () => request });
  const stop = observer.subscribe(() => {});
  expect(observer.getCurrentResult()).toMatchObject({ data: payload, isPending: false, isFetching: true, isPlaceholderData: true });
  const done = observer.refetch();
  finish({ rows: [{ name: "China", visitors: 13 }] });
  await done;
  expect(observer.getCurrentResult()).toMatchObject({ data: { rows: [{ name: "China", visitors: 13 }] }, isPlaceholderData: false, isFetching: false });
  stop(); client.clear();
});

test("snapshot isolation includes team, site, timezone, date, filter, history, interval and details", () => {
  const client = new QueryClient();
  client.setQueryData(reportQueryOptions(client, scope, "report", ["country", 9]).queryKey, payload);
  const changes: Partial<ReportScope>[] = [
    { site: { ...scope.site, teamId: "other" } }, { site: { ...scope.site, id: "other" } },
    { site: { ...scope.site, timezone: "UTC" } }, { filters: [{ dimension: "country", operator: "is", values: ["CN"] }] as ReportScope["filters"] },
    { includeImported: false }, { interval: "day" }, { refreshWindow: reportRefreshWindow({ period: "yesterday" }, now, "Asia/Shanghai") },
    { refreshWindow: reportRefreshWindow({ period: "today" }, now + 86400000, "Asia/Shanghai") },
  ];
  for (const change of changes) expect(reportQueryOptions(client, { ...scope, ...change }, "report", ["country", 9]).placeholderData()).toBeUndefined();
  for (const details of [["browser", 9], ["country", 250], ["country", 9, "search"]])
    expect(reportQueryOptions(client, scope, "report", details).placeholderData()).toBeUndefined();
  expect(reportQueryOptions(client, scope, "property-values", ["country", 9]).placeholderData()).toBeUndefined();
  client.clear();
});

test("path columns in useQueries retain only their own successful snapshot", () => {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  client.setQueryData(reportQueryOptions(client, scope, "explore", ["forward", []]).queryKey, payload);
  const next = { ...scope, end: now + 5000 };
  const options = (path: string[]) => ({ ...reportQueryOptions<typeof payload>(client, next, "explore", ["forward", path]), queryFn: async () => payload, enabled: false });
  const observer = new QueriesObserver(client, [options([]), options(["/new-path"])]);
  expect(observer.getCurrentResult()[0]).toMatchObject({ data: payload, isPending: false });
  expect(observer.getCurrentResult()[1]).toMatchObject({ data: undefined, isPending: true });
  observer.destroy(); client.clear();
});

test("refreshing a completed range refreshes each card once and isolates a failed card", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const historical = { ...scope, refreshWindow: "completed-day", refreshAt: 1 };
  let overviewCalls = 0, sourceCalls = 0;
  const overviewOptions = (refreshAt: number) => ({
    ...reportQueryOptions<{ visitors: number }>(client, { ...historical, refreshAt }, "overview-card"),
    queryFn: async () => { overviewCalls++; throw new Error("Overview unavailable"); },
  });
  const sourceOptions = (refreshAt: number) => ({
    ...reportQueryOptions<typeof payload>(client, { ...historical, refreshAt }, "/reports/sources"),
    queryFn: async () => { sourceCalls++; return payload; },
  });
  const observers = new QueriesObserver(client, [overviewOptions(1), sourceOptions(1)]);
  const stop = observers.subscribe(() => {});
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(observers.getCurrentResult()[0]?.status).toBe("error");
  expect(observers.getCurrentResult()[1]).toMatchObject({ status: "success", data: payload });
  expect([overviewCalls, sourceCalls]).toEqual([1, 1]);

  observers.setQueries([overviewOptions(2), sourceOptions(2)]);
  expect(observers.getCurrentResult()[1]).toMatchObject({ data: payload, isPlaceholderData: true });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect([overviewCalls, sourceCalls]).toEqual([2, 2]);
  expect(observers.getCurrentResult()[0]?.status).toBe("error");
  expect(observers.getCurrentResult()[1]).toMatchObject({ status: "success", data: payload });
  stop(); observers.destroy(); client.clear();
});

test("card request bodies omit client-only cache identity", () => {
  expect(reportBody({ ...scope, refreshAt: now })).toEqual({
    start: scope.start, end: scope.end, filters: [], includeImported: true, interval: "hour",
  });
});

test("site card refreshes match only this site's card queries", () => {
  const cards = siteReportQuery(scope.site);
  expect(cards({ queryKey: reportQueryOptions(new QueryClient(), scope, "/reports/sources").queryKey })).toBe(true);
  expect(cards({ queryKey: ["current-visitors", "one"] })).toBe(false);
  expect(cards({ queryKey: ["/reports/sources", "team", "other"] })).toBe(false);
  expect(cards({ queryKey: ["/reports/sources", "other-team", "one"] })).toBe(false);
});

test("returning to the page advances the cutoff instead of re-reading the old one", async () => {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
  cache.mount();
  const owner = { id: "site", teamId: "team", timezone: "UTC" } as Site;
  let calls = 0, refreshes = 0;
  const options = reportQueryOptions<number>(cache, { site: owner, start: 0, end: 1, filters: [], refreshWindow: "w" }, "card");
  const observer = new QueryObserver<number>(cache, { ...options, queryFn: async () => ++calls });
  const stop = observer.subscribe(() => {});
  await observer.refetch();
  const stopResume = onReportResume(() => refreshes++);
  focusManager.setFocused(false); focusManager.setFocused(true);
  onlineManager.setOnline(false); onlineManager.setOnline(true);
  await Promise.resolve();
  expect(refreshes).toBe(2);
  expect(calls).toBe(1);
  stopResume();
  focusManager.setFocused(false); focusManager.setFocused(true);
  expect(refreshes).toBe(2);
  focusManager.setFocused(undefined);
  stop(); cache.unmount(); cache.clear();
});
