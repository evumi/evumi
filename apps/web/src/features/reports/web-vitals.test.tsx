import { expect, test } from "bun:test";
import { renderToReadableStream } from "react-dom/server";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DataTableProvider } from "@evumi/data-table";
import * as m from "@evumi/i18n/messages";
import { defaultPublicSettings, type DashboardFilter, type Site, type WebVitalsBreakdown, type WebVitalsReport } from "@evumi/shared";
import { metricComparisonRange } from "../../lib/metric-comparison";
import { safeDateSelection, safeReportRange, type DateSelection } from "../../lib/report-range";
import { vitalsKey, vitalsRankingId, vitalsRankingKey } from "../../lib/web-vitals";
import { WebVitalsPage } from "./web-vitals";

const now = Date.UTC(2026, 2, 12, 12);
const member = { id: "site-1", teamId: "team-1", name: "", domain: "example.com", timezone: "UTC", createdAt: 0, canEdit: true } as Site;
const escaped = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#x27;");
const stat = (samples: number, p75: number | null, rating: "good" | "needs-improvement" | "poor" | null, good: number, poor: number) =>
  ({ samples, p75, rating, good, needsImprovement: samples - good - poor, poor });
const report: WebVitalsReport = {
  minSamples: 20,
  metrics: [
    { metric: "LCP", ...stat(1840, 2510, "needs-improvement", 1361, 148) },
    { metric: "INP", ...stat(12, null, null, 11, 0) },
    { metric: "CLS", ...stat(1700, 0.05, "good", 1600, 20) },
    { metric: "FCP", ...stat(1840, 12400, "poor", 100, 1500) },
    { metric: "TTFB", ...stat(0, null, null, 0, 0) },
  ],
  series: [
    { date: "2026-03-05", metrics: { LCP: { p75: 2480, samples: 61 } } },
    { date: "2026-03-07", metrics: { LCP: { p75: null, samples: 4 } } },
  ],
};
const earlier: WebVitalsReport = { minSamples: 20, series: [], metrics: report.metrics.map((s) => (s.metric === "LCP" ? { ...s, p75: 2000, rating: "good" } : s)) };
const pages: WebVitalsBreakdown = {
  minSamples: 20, dimension: "page", metric: "LCP", total: 2, hasMore: false,
  rows: [
    { name: "/pricing", ...stat(400, 4500, "poor", 100, 250) },
    { name: "/rare", ...stat(5, null, null, 5, 0) },
  ],
};
const none: WebVitalsReport = { minSamples: 20, series: [], metrics: report.metrics.map((s) => ({ metric: s.metric, ...stat(0, null, null, 0, 0) })) };

/** Renders the view at its real address with the given responses already in the query cache. */
async function view(site: Site, selection: DateSelection, filters: DashboardFilter[], seed: (client: QueryClient, range: ReturnType<typeof safeReportRange>) => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  seed(client, safeReportRange(selection, now, site.timezone));
  const root = createRootRoute();
  const routes = [
    createRoute({ getParentRoute: () => root, path: "$domain/vitals", component: () => <WebVitalsPage site={site} selection={selection} filters={filters} onFilter={() => {}} now={now} /> }),
    createRoute({ getParentRoute: () => root, path: "$domain/settings/$section", component: () => null }),
    createRoute({ getParentRoute: () => root, path: "docs/$", component: () => null }),
  ];
  const router = createRouter({ routeTree: root.addChildren(routes), history: createMemoryHistory({ initialEntries: ["/example.com/vitals"] }), isServer: true, origin: "http://localhost" });
  await router.load();
  const stream = await renderToReadableStream(<QueryClientProvider client={client}><DataTableProvider><RouterProvider router={router as never} /></DataTableProvider></QueryClientProvider>);
  await stream.allReady;
  return (await new Response(stream).text()).replace(/<!--[\s\S]*?-->/g, "");
}
const ranking = (range: { start: number; end: number }, filters: DashboardFilter[], dimension: "page" | "device") =>
  vitalsRankingId(range, filters, { dimension, metric: "LCP", sort: "p75", direction: "desc", search: "" });

test("the view shows each p75 with its rating and sample size, and says when there is not enough data", async () => {
  const selection: DateSelection = { period: "7d" };
  const html = await view(member, selection, [], (client, range) => {
    const compare = metricComparisonRange(selection, range, "UTC")!;
    client.setQueryData(vitalsKey(member, range, []), report);
    client.setQueryData(vitalsKey(member, { start: compare.start, end: compare.end }, []), earlier);
    client.setQueryData(vitalsRankingKey(member, ranking(range, [], "page"), 0), pages);
  });
  expect(html).toContain(escaped(m.vitals_title()));
  // LCP: a percentile, its rating in words, the sample count and the change against the previous period.
  expect(html).toContain("2.51 s");
  expect(html).toContain(escaped(m.vitals_rating_needs_improvement()));
  expect(html).toContain(escaped(m.vitals_samples({ count: "1,840" })));
  // 2.51 s against 2 s in the previous seven days: 26% slower, described in words for assistive technology.
  expect(html).toContain(escaped(m.metric_comparison_increase({ value: "26%" })));
  // INP has 12 samples: no percentile, no rating, no distribution, but the count and the rule.
  expect(html).toContain(escaped(m.vitals_not_enough()));
  expect(html).toContain(escaped(m.vitals_samples_of({ count: "12", min: 20 })));
  expect(html).toContain(escaped(m.vitals_not_enough_detail({ count: "12", min: 20 })));
  // TTFB has nothing at all.
  expect(html).toContain(escaped(m.vitals_no_samples()));
  // CLS is unitless; slow FCP reads in seconds.
  expect(html).toContain(">0.05<");
  expect(html).toContain("12.4 s");
  // The selected metric explains its thresholds and distribution in text, not only in color.
  expect(html).toContain(escaped(m.vitals_thresholds({ good: "2.5 s", poor: "4 s" })));
  expect(html).toContain(escaped(m.vitals_distribution({ good: 74, needs: 18, poor: 8 })));
  expect(html).toContain(escaped(m.vitals_trend_note({ min: 20 })));
  // Ranking: the slowest page with its rating, and a page that has too few samples for a percentile.
  expect(html).toContain("/pricing");
  expect(html).toContain("4.5 s");
  expect(html).toContain(escaped(m.vitals_rating_poor()));
  expect(html).toContain(escaped(m.vitals_filter_row({ value: "/rare" })));
  expect(html).toContain(escaped(m.vitals_not_enough_detail({ count: "5", min: 20 })));
  expect(html).toContain(escaped(m.vitals_good_share({ share: 25 })));
  // The honesty notes are always on the page.
  for (const note of [m.vitals_note_samples({ min: 20 }), m.vitals_note_browsers(), m.vitals_note_imported()]) expect(html).toContain(escaped(note));
  expect(html).toContain('href="/docs/guides/web-vitals"');
});

test("before the answer arrives the view shows a skeleton, never zeros", async () => {
  const html = await view(member, { period: "7d" }, [], () => {});
  expect(html).toContain('data-slot="skeleton"');
  expect(html).not.toContain("0 ms");
  expect(html).not.toContain(escaped(m.vitals_empty_title()));
});

test("a site without samples explains why and offers editors the way to turn collection on", async () => {
  const seed = (filters: DashboardFilter[]) => (client: QueryClient, range: { start: number; end: number; interval: "minute" | "hour" | "day" | "month" }) =>
    client.setQueryData(vitalsKey(member, range, filters), none);
  const empty = await view(member, { period: "7d" }, [], seed([]));
  expect(empty).toContain(escaped(m.vitals_empty_title()));
  expect(empty).toContain(escaped(m.vitals_empty_body()));
  expect(empty).toContain('href="/example.com/settings/installation"');
  expect(empty).toContain(escaped(m.vitals_note_imported()));

  const goal: DashboardFilter[] = [{ dimension: "goal", operator: "is", values: ["g1"] }];
  const filtered = await view(member, { period: "7d" }, goal, seed(goal));
  expect(filtered).toContain(escaped(m.vitals_empty_other_events()));
  // With filters applied the cause is the filter, so the installation link is not suggested.
  expect(filtered).not.toContain("/settings/installation");

  const device: DashboardFilter[] = [{ dimension: "device", operator: "is", values: ["Tablet"] }];
  expect(await view(member, { period: "7d" }, device, seed(device))).toContain(escaped(m.vitals_empty_filtered()));
  const viewer = { ...member, canEdit: false };
  expect(await view(viewer, { period: "7d" }, [], seed([]))).not.toContain("/settings/installation");
});

test("a public page with hidden paths offers no page ranking", async () => {
  const base = defaultPublicSettings();
  const shared: Site = { ...member, canEdit: false, publicAccess: true, publicSettings: { ...base, hidePaths: true, sections: { ...base.sections, vitals: true } } };
  const devices: WebVitalsBreakdown = { ...pages, dimension: "device", rows: [{ name: "Mobile", ...stat(900, 3100, "needs-improvement", 500, 100) }] };
  const html = await view(shared, { period: "7d" }, [], (client, range) => {
    client.setQueryData(vitalsKey(shared, range, []), report);
    client.setQueryData(vitalsRankingKey(shared, ranking(range, [], "device"), 0), devices);
  });
  expect(html).toContain("3.1 s");
  expect(html).toContain(escaped(m.vitals_breakdown_label({ metric: "LCP", dimension: m.devices_e15064() })));
  expect(html).not.toContain(escaped(m.vitals_breakdown_label({ metric: "LCP", dimension: m.pages_452c7b() })));
  expect(html).not.toContain("/pricing");
});

test("initial render registers summary, comparison and breakdown queries in parallel and keeps snapshots across cutoff refreshes only", async () => {
  const selection: DateSelection = { period: "today" };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  const renderAt = async (at: number, filters: DashboardFilter[] = []) => {
    const root = createRootRoute();
    const routes = [
      createRoute({ getParentRoute: () => root, path: "$domain/vitals", component: () => <WebVitalsPage site={member} selection={selection} filters={filters} onFilter={() => {}} now={at} /> }),
      createRoute({ getParentRoute: () => root, path: "$domain/settings/$section", component: () => null }),
      createRoute({ getParentRoute: () => root, path: "docs/$", component: () => null }),
    ];
    const router = createRouter({ routeTree: root.addChildren(routes), history: createMemoryHistory({ initialEntries: ["/example.com/vitals"] }), isServer: true, origin: "http://localhost" });
    await router.load();
    const stream = await renderToReadableStream(<QueryClientProvider client={client}><DataTableProvider><RouterProvider router={router as never} /></DataTableProvider></QueryClientProvider>);
    await stream.allReady;
    return (await new Response(stream).text()).replace(/<!--[\s\S]*?-->/g, "");
  };

  // Cold render before summary resolves still registers the breakdown query immediately (no sequential waterfall).
  await renderAt(now);
  const coldKeys = client.getQueryCache().getAll().map((q) => q.queryKey[0]);
  expect(coldKeys).toContain("web-vitals");
  expect(coldKeys).toContain("web-vitals-breakdown");

  // Seed the completed snapshot at `now` (reusing the real meta registered by WebVitalsPage),
  // then advance cutoff by 30s within the same calendar day.
  const effective = safeDateSelection(selection, now, member.timezone);
  const range = safeReportRange(effective, now, member.timezone);
  client.setQueryData(vitalsKey(member, range, []), report);
  client.setQueryData(vitalsRankingKey(member, ranking(range, [], "page"), 0), pages);

  const refreshed = await renderAt(now + 30_000);
  expect(refreshed).toContain("2.51 s");
  expect(refreshed).toContain("/pricing");
  expect(refreshed).not.toContain('data-slot="skeleton"');

  // A different filter must never borrow the unfiltered snapshot.
  const filtered = await renderAt(now + 30_000, [{ dimension: "device", operator: "is", values: ["Mobile"] }]);
  expect(filtered).toContain('data-slot="skeleton"');
  expect(filtered).not.toContain("/pricing");
  client.clear();
});

test("sparse-sample periods show the shared sample volume chart and omit distribution bars below minSamples", async () => {
  const sparse: WebVitalsReport = {
    minSamples: 20,
    metrics: [
      { metric: "LCP", ...stat(14, null, null, 10, 2) },
      { metric: "INP", ...stat(8, null, null, 7, 0) },
      { metric: "CLS", ...stat(14, null, null, 13, 0) },
      { metric: "FCP", ...stat(14, null, null, 11, 1) },
      { metric: "TTFB", ...stat(0, null, null, 0, 0) },
    ],
    series: [
      { date: String(Date.UTC(2026, 2, 12, 8)), metrics: { LCP: { p75: null, samples: 6 } } },
      { date: String(Date.UTC(2026, 2, 12, 10)), metrics: { LCP: { p75: null, samples: 8 } } },
    ],
  };
  const html = await view(member, { period: "today" }, [], (client, range) => {
    client.setQueryData(vitalsKey(member, range, []), sparse);
    client.setQueryData(vitalsRankingKey(member, ranking(range, [], "page"), 0), { ...pages, rows: [] });
  });
  expect(html).toContain(escaped(m.vitals_sample_activity_title()));
  expect(html).toContain(escaped(m.vitals_cwv_collecting({ measured: 0 })));
  // Below minSamples, no percentage distribution legend or role="img" bar is rendered for LCP.
  expect(html).not.toContain(escaped(m.vitals_distribution({ good: 71.4, needs: 14.3, poor: 14.3 })));
  // No hardcoded English clear-search label or invalid role="list" around metric buttons.
  expect(html).not.toContain('aria-label="Clear search"');
  expect(html).not.toContain('role="list"');
});
