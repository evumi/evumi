import { expect, test } from "bun:test";
import { renderToReadableStream } from "react-dom/server";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DataTableProvider } from "@evumi/data-table";
import * as m from "@evumi/i18n/messages";
import { canViewSection, defaultPublicSettings, type DashboardFilter, type ErrorIssueDetail, type ErrorsReport, type Site } from "@evumi/shared";
import { safeDateSelection, safeReportRange, type DateSelection } from "../../lib/report-range";
import { bucketStart, errorIssueKey, errorOrder, errorsKey, filtersSelectOtherEvents, formatBucketTime, formatOccurrencePayload, formatRelativeTime, formatStackDocument, parseStoredFrame, shortFingerprint, sparklinePoints } from "../../lib/errors";
import { selfTrackingPath } from "../../lib/self-tracking";
import { canonicalSiteLocation } from "../../lib/site-routes";
import { compactSiteSearch, validateSiteSearch } from "../../lib/site-search";
import { ErrorCodeViewer, ErrorDiffViewer } from "./error-code-viewer";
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
  expect(html).toContain("#01234567");
  expect(html).toContain('href="/docs/guides/error-tracking"');
});

test("stack frame parser and occurrence payload formatter produce deterministic output for diffs and highlighting", () => {
  expect(parseStoredFrame("pay /assets/checkout.[hash].js:42:18")).toEqual({
    raw: "pay /assets/checkout.[hash].js:42:18",
    fn: "pay",
    path: "/assets/checkout.[hash].js",
    fileName: "checkout.[hash].js",
    line: "42",
    col: "18",
  });
  expect(parseStoredFrame("? /app.js:3:9").fn).toBe("");
  expect(parseStoredFrame("bound handleClick /assets/app.js:12:4")).toEqual({
    raw: "bound handleClick /assets/app.js:12:4",
    fn: "bound handleClick",
    path: "/assets/app.js",
    fileName: "app.js",
    line: "12",
    col: "4",
  });
  expect(parseStoredFrame("get total /assets/cart.js:7:2").fn).toBe("get total");
  // Sub-day buckets on 7-day ranges include time-of-day so consecutive buckets are distinct.
  const weekRange = { start: Date.UTC(2026, 2, 1, 0, 0), end: Date.UTC(2026, 2, 8, 0, 0) };
  expect(formatBucketTime(weekRange.start, weekRange, "UTC", "en", 24)).not.toBe(
    formatBucketTime(weekRange.start + 7 * 3_600_000, weekRange, "UTC", "en", 24),
  );
  // Multi-year ranges include the year.
  const multiYear = { start: Date.UTC(2024, 0, 1), end: Date.UTC(2026, 6, 1) };
  expect(formatBucketTime(multiYear.start, multiYear, "UTC", "en", 24)).toContain("2024");
  // Relative time rounding boundaries never format "60 min." or "24 hr.".
  expect(formatRelativeTime(now - 3_580_000, now, "en", "UTC")).not.toContain("60");
  expect(formatRelativeTime(now - 85_000_000, now, "en", "UTC")).not.toContain("24");
  expect(shortFingerprint("0123456789abcdef")).toBe("#01234567");
  const issue = report.issues[0]!;
  expect(formatStackDocument(issue, undefined, ["pay /app.js:3:9"])).toBe("TypeError: Cannot read properties of undefined\n    at pay (/app.js:3:9)\n");
  const json = JSON.parse(formatOccurrencePayload(issue, {
    at: now,
    sessionId: "s1",
    pathname: "/checkout",
    browser: "Chrome",
    os: "Mac",
    device: "Desktop",
    release: "2.3.1",
    source: "window",
    message: issue.message,
  }, ["pay /app.js:3:9"], "UTC"));
  expect(json).toMatchObject({
    fingerprint: issue.fingerprint,
    type: "TypeError",
    handled: false,
    context: { page: "/checkout", browser: "Chrome", os: "Mac", device: "Desktop", sessionId: "s1" },
    stackFrames: [{ function: "pay", file: "/app.js", line: 3, column: 9 }],
  });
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

test("issue URL state validates fingerprints and IssueDetailView renders frames, tag shares, SSR fallback and cutoff snapshots", async () => {
  const validFp = "0123456789abcdef";
  expect(validateSiteSearch({ view: "errors", issue: validFp }, []).issue).toBe(validFp);
  expect(validateSiteSearch({ view: "errors", issue: "0000000000000000" }, []).issue).toBeUndefined();
  expect(validateSiteSearch({ view: "errors", issue: "not-hex" }, []).issue).toBeUndefined();
  expect(compactSiteSearch({ issue: validFp }, "errors")).toEqual({ issue: validFp });
  expect(compactSiteSearch({ issue: validFp }, "overview")).toEqual({});

  const detail: ErrorIssueDetail = {
    trendBuckets: 24,
    issue: { ...report.issues[0]!, occurrences: 60, source: "window", pathname: "/checkout", culprit: "pay /app.js:3:9" },
    frames: ["pay /app.js:3:9", "bound handleClick /app.js:12:4"],
    breakdowns: {
      page: Array.from({ length: 10 }, (_, i) => ({ name: `/p/${i}`, occurrences: 1, visitors: 1 })),
      browser: [{ name: "Chrome", occurrences: 40, visitors: 20 }],
      os: [{ name: "macOS", occurrences: 60, visitors: 30 }],
      device: [{ name: "Desktop", occurrences: 60, visitors: 30 }],
      release: [{ name: "2.3.1", occurrences: 60, visitors: 30 }],
    },
    recent: [{
      at: now - 60_000, sessionId: "s1", pathname: "/checkout", browser: "Chrome", os: "macOS", device: "Desktop",
      release: "2.3.1", source: "window", message: "Cannot read properties of undefined", frames: ["pay /app.js:3:9"],
    }],
  };

  const selection: DateSelection = { period: "today" };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  const renderDetailAt = async (at: number) => {
    const root = createRootRoute();
    const routes = [
      createRoute({ getParentRoute: () => root, path: "$domain/errors", component: () => <ErrorsPage site={member} selection={selection} filters={[]} now={at} issue={validFp} onOpenIssue={() => {}} /> }),
      createRoute({ getParentRoute: () => root, path: "$domain/settings/$section", component: () => null }),
      createRoute({ getParentRoute: () => root, path: "docs/$", component: () => null }),
    ];
    const router = createRouter({ routeTree: root.addChildren(routes), history: createMemoryHistory({ initialEntries: ["/example.com/errors"] }), isServer: true, origin: "http://localhost" });
    await router.load();
    const stream = await renderToReadableStream(<QueryClientProvider client={client}><DataTableProvider><RouterProvider router={router as never} /></DataTableProvider></QueryClientProvider>);
    await stream.allReady;
    return (await new Response(stream).text()).replace(/<!--[\s\S]*?-->/g, "");
  };

  await renderDetailAt(now);
  const range = safeReportRange(safeDateSelection(selection, now, member.timezone), now, member.timezone);
  client.setQueryData(errorIssueKey(member, range, [], validFp), detail);

  const html = await renderDetailAt(now);
  expect(html).toContain("pay");
  expect(html).toContain("/assets/app.js".replace("/assets", ""));
  // Page breakdown denominator uses issue.occurrences (60), so 1/60 is 2% (never 10%) and capped count shows 10+.
  expect(html).toContain("10+");
  expect(html).toContain("2% · 1");
  // SSR renders plain <pre> fallback cleanly for code & diff viewers without touching browser globals.
  expect(html).toContain("at pay (/app.js:3:9)");
  const diffStream = await renderToReadableStream(
    <>
      <ErrorCodeViewer name="stack.js" contents={"line1\n"} lang="javascript" />
      <ErrorDiffViewer oldFile={{ name: "a.json", contents: "{\"a\":1}\n", lang: "json" }} newFile={{ name: "b.json", contents: "{\"a\":2}\n", lang: "json" }} />
    </>,
  );
  await diffStream.allReady;
  const diffHtml = await new Response(diffStream).text();
  expect(diffHtml).toContain("line1");
  expect(diffHtml).toContain("&quot;a&quot;:2");

  // Advancing cutoff within the same calendar day keeps the detail snapshot (no Skeleton flash) and does not query the hidden list.
  const refreshed = await renderDetailAt(now + 30_000);
  expect(refreshed).toContain("pay");
  expect(refreshed).not.toContain('data-slot="skeleton"');
  expect(client.getQueryCache().findAll({ queryKey: ["errors"] }).filter((q) => q.state.fetchStatus === "fetching")).toHaveLength(0);
  client.clear();
});
