import { expect, test } from "bun:test";
import { renderToReadableStream } from "react-dom/server";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DataTableProvider } from "@evumi/data-table";
import * as m from "@evumi/i18n/messages";
import { canViewSection, defaultPublicSettings, type DashboardFilter, type ErrorsReport, type Site } from "@evumi/shared";
import { safeDateSelection, safeReportRange, type DateSelection } from "../../lib/report-range";
import { bucketStart, errorIssueKey, errorOrder, errorsKey, filtersSelectOtherEvents, sparklinePoints } from "../../lib/errors";
import { selfTrackingPath } from "../../lib/self-tracking";
import { canonicalSiteLocation } from "../../lib/site-routes";
import { ErrorsPage } from "./errors";

const now = Date.UTC(2026, 2, 12, 12);
const member = { id: "site-1", teamId: "team-1", name: "", domain: "example.com", timezone: "UTC", createdAt: 0, canEdit: true } as Site;
const escaped = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#x27;");
const trend = (n: number) => Array.from({ length: 24 }, (_, i) => (i === 3 ? n : 0));
const report: ErrorsReport = {
  trendBuckets: 24, total: 1, hasMore: false, releases: ["2.3.1"],
  summary: { occurrences: 14, visitors: 9, issues: 1, noise: { extension: 2, opaque: 1 }, trend: trend(14) },
  issues: [{ fingerprint: "0123456789abcdef", type: "TypeError", message: "Cannot read properties of undefined", origin: "own", release: "2.3.1", occurrences: 14, visitors: 9, firstSeen: now - 86_400_000, lastSeen: now - 3_600_000, trend: trend(14) }],
};
const empty: ErrorsReport = { trendBuckets: 24, total: 0, hasMore: false, releases: [], summary: { occurrences: 0, visitors: 0, issues: 0, noise: { extension: 0, opaque: 0 }, trend: trend(0) }, issues: [] };
const defaults = { sort: "occurrences", direction: "desc", search: "", release: "", origin: "", limit: 10, offset: 0 };

async function view(site: Site, filters: DashboardFilter[], data: ErrorsReport) {
  const selection: DateSelection = { period: "7d" };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const range = safeReportRange(safeDateSelection(selection, now, site.timezone), now, site.timezone);
  client.setQueryData(errorsKey(site, range, filters, defaults), data);
  const root = createRootRoute();
  const routes = [
    createRoute({ getParentRoute: () => root, path: "$domain/errors", component: () => <ErrorsPage site={site} selection={selection} filters={filters} now={now} /> }),
    createRoute({ getParentRoute: () => root, path: "$domain/settings/$section", component: () => null }),
    createRoute({ getParentRoute: () => root, path: "docs/$", component: () => null }),
  ];
  const router = createRouter({ routeTree: root.addChildren(routes), history: createMemoryHistory({ initialEntries: ["/example.com/errors"] }), isServer: true, origin: "http://localhost" });
  await router.load();
  const stream = await renderToReadableStream(<QueryClientProvider client={client}><DataTableProvider><RouterProvider router={router as never} /></DataTableProvider></QueryClientProvider>);
  await stream.allReady;
  return (await new Response(stream).text()).replace(/<!--[\s\S]*?-->/g, "");
}

test("the page shows issues with their message, origin, release, counts, trend and the filtered noise", async () => {
  const html = await view(member, [], report);
  for (const text of [m.errors_title(), "TypeError", "Cannot read properties of undefined", m.errors_origin_own(), "2.3.1", m.errors_kpi_visitors(), m.errors_note_range(), escaped(m.errors_noise({ count: "3" }))])
    expect(html).toContain(escaped(text));
  expect(html).toContain("<polyline");
  expect(html).toContain('href="/docs/guides/error-tracking"');
});

test("an empty report offers to enable tracking to editors; filters change the explanation", async () => {
  const html = await view(member, [], empty);
  expect(html).toContain(escaped(m.errors_empty_title()));
  expect(html).toContain("/example.com/settings/installation");
  expect(html).toContain(escaped(m.errors_empty_body()));
  const goal: DashboardFilter[] = [{ dimension: "goal", operator: "is", values: ["g1"] }];
  const filtered = await view(member, goal, empty);
  expect(filtered).toContain(escaped(m.errors_empty_other_events()));
  expect(filtered).not.toContain("/settings/installation");
  const device: DashboardFilter[] = [{ dimension: "device", operator: "is", values: ["Mobile"] }];
  expect(await view(member, device, empty)).toContain(escaped(m.errors_empty_filtered()));
  expect(await view({ ...member, canEdit: false }, [], empty)).not.toContain("/settings/installation");
});

test("the view is a member route and is never offered on a public share page", () => {
  const publicSite = { ...member, publicAccess: true, publicSettings: { ...defaultPublicSettings(), sections: Object.fromEntries(Object.keys(defaultPublicSettings().sections).map((key) => [key, true])) } } as Site;
  expect(canViewSection(member, "errors")).toBe(true);
  expect(canViewSection(publicSite, "errors")).toBe(false);
  expect(canonicalSiteLocation("/example.com/errors", { view: "overview" } as never)?.pathname).toBe("/example.com/errors");
  expect(selfTrackingPath("/example.com/errors")).toBe("/:domain/errors");
  // A share page's errors path is not a tracked template: the route exists but renders unavailable.
  expect(selfTrackingPath("/share/abc123/errors")).toBeNull();
});

test("table order, cache keys and sparkline geometry", () => {
  expect(errorOrder([])).toEqual({ sort: "occurrences", direction: "desc" });
  expect(errorOrder([{ id: "lastSeen", desc: false }])).toEqual({ sort: "lastSeen", direction: "asc" });
  expect(errorOrder([{ id: "visitors", desc: true }])).toEqual({ sort: "visitors", direction: "desc" });
  expect(errorOrder([{ id: "trend", desc: true }]).sort).toBe("occurrences");
  const range = { start: 0, end: 24_000 };
  expect(errorsKey(member, range, [], defaults)).not.toEqual(errorsKey(member, { start: 0, end: 25_000 }, [], defaults));
  expect(errorsKey(member, range, [], defaults)).not.toEqual(errorsKey(member, range, [], { ...defaults, release: "1" }));
  expect(errorIssueKey(member, range, [], "a")).not.toEqual(errorIssueKey(member, range, [], "b"));
  expect(bucketStart(range, 24, 12)).toBe(12_000);
  expect(sparklinePoints([0, 0], 10, 10)).toBe("0.0,9.0 10.0,9.0");
  expect(sparklinePoints([0, 5, 10], 20, 10).split(" ")).toHaveLength(3);
  expect(sparklinePoints([4], 10, 10)).toBe("");
  expect(filtersSelectOtherEvents([{ dimension: "event", operator: "is", values: ["x"] }])).toBe(true);
});

test("cutoff refreshes retain matching error issues while isolating across filters", async () => {
  const selection: DateSelection = { period: "today" };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  const renderAt = async (at: number, filters: DashboardFilter[] = []) => {
    const root = createRootRoute();
    const routes = [
      createRoute({ getParentRoute: () => root, path: "$domain/errors", component: () => <ErrorsPage site={member} selection={selection} filters={filters} now={at} /> }),
      createRoute({ getParentRoute: () => root, path: "$domain/settings/$section", component: () => null }),
      createRoute({ getParentRoute: () => root, path: "docs/$", component: () => null }),
    ];
    const router = createRouter({ routeTree: root.addChildren(routes), history: createMemoryHistory({ initialEntries: ["/example.com/errors"] }), isServer: true, origin: "http://localhost" });
    await router.load();
    const stream = await renderToReadableStream(<QueryClientProvider client={client}><DataTableProvider><RouterProvider router={router as never} /></DataTableProvider></QueryClientProvider>);
    await stream.allReady;
    return (await new Response(stream).text()).replace(/<!--[\s\S]*?-->/g, "");
  };

  await renderAt(now);
  const range = safeReportRange(safeDateSelection(selection, now, member.timezone), now, member.timezone);
  client.setQueryData(errorsKey(member, range, [], defaults), report);

  const refreshed = await renderAt(now + 30_000);
  expect(refreshed).toContain("Cannot read properties of undefined");
  expect(refreshed).not.toContain('data-slot="skeleton"');

  const filtered = await renderAt(now + 30_000, [{ dimension: "device", operator: "is", values: ["Mobile"] }]);
  expect(filtered).toContain('data-slot="skeleton"');
  expect(filtered).not.toContain("Cannot read properties of undefined");
  client.clear();
});
