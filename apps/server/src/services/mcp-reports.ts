import { breakdownCardPaths, errorIssueOrigins, errorSorts, webVitalCardPaths, webVitalNames, webVitalSorts, type Site } from "@evumi/shared";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { journeyQuery, reportFilters, reportOptions, requireReportRange } from "./mcp-query";
import type { ReportService } from "./reports";
import type { RetentionService } from "./retention";
import { userPrincipal } from "./report-principal";

export const cardRange = {
  siteId: z.string().min(1),
  start: z.number().int().nonnegative().describe("Inclusive UTC epoch milliseconds; use the site timezone for calendar dates."),
  end: z.number().int().positive().describe("Exclusive UTC epoch milliseconds; at most 366 days."),
};
const scope = {
  ...cardRange,
  interval: z.enum(["minute", "hour", "day", "month"]).optional(),
  includeImported: z.boolean().default(true),
  filters: reportFilters.optional(),
};
const paging = {
  limit: z.number().int().min(1).max(100).default(9),
  offset: z.number().int().min(0).max(10000).default(0),
  search: z.string().max(200).default(""),
  sort: z.enum(["name", "visitors", "bounceRate", "visitDuration"]).default("visitors"),
  direction: z.enum(["asc", "desc"]).default("desc"),
};
type Result = (action: () => unknown) => Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }>;

/** Each tool has one resource and one bounded query; no tool selects a report type. */
export function registerReportTools(server: McpServer, reports: ReportService, userId: string, requireSite: (id: string) => Site, result: Result, retention?: RetentionService) {
  const principal = userPrincipal(userId);
  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  function register<S extends Record<string, z.ZodType>>(name: string, description: string, inputSchema: S, run: (args: z.infer<z.ZodObject<S>>) => unknown) {
    const schema = z.object(inputSchema);
    server.registerTool(name, { description, inputSchema: schema, annotations }, (args: unknown) => result(() => {
      const input = schema.parse(args), authorization = input as {siteId: string; start?: number; end?: number};
      requireSite(authorization.siteId);
      if (authorization.start !== undefined && authorization.end !== undefined) requireReportRange({start: authorization.start, end: authorization.end});
      return run(input);
    }));
  }
  register("query_overview", "Read only overview metrics and trend. No page, source or event rankings. Imported daily data can coarsen the returned series interval.", scope,
    args => reports.overviewCard(principal, args.siteId, args));
  register("query_metrics", "Read overview totals only, including history coverage. Use for metric comparisons when no trend is needed; does not calculate a time series or all-time event bounds.", scope,
    args => reports.overviewMetrics(principal, args.siteId, args));
  for (const [dimension, path] of Object.entries(breakdownCardPaths)) {
    const name = "query_" + path.slice("/reports/".length).replaceAll("-", "_");
    register(name, `Read the ${dimension} ranking only, with filters, search, sorting and pagination. Use separate tools for other cards.`, { ...scope, ...paging,
      sort: dimension === "event" ? z.enum(["name", "visitors"]).default("visitors") : paging.sort,
    },
      args => reports.breakdown(principal, args.siteId, args, dimension as keyof typeof breakdownCardPaths));
  }
  register("query_goals", "Read goal conversion counts and rates only. Use list_goals to discover saved goal IDs.", scope,
    args => reports.goals(principal, args.siteId, args));
  register("list_report_properties", "Discover property keys available in this reporting scope. Use query_property_values for a selected property.", scope,
    args => reports.properties(principal, args.siteId, args));
  register("query_property_values", "Read values for one property only. Property names are literal keys without the prop: prefix.", {
    ...scope, ...paging, property: z.string().min(1).max(200), sort: z.enum(["name", "visitors"]).default("visitors"),
  }, args => reports.propertyValues(principal, args.siteId, args));
  const detailPaging = reportOptions.omit({ kind: true }).shape;
  for (const kind of ["pages", "events", "sessions", "realtime"] as const) {
    const session = kind === "sessions" || kind === "realtime";
    register(kind === "realtime" ? "query_realtime_activity" : `query_${kind}_details`, `Read ${kind} details only. Realtime uses native events; other details can include imported raw events. Pagination does not change the visitor total.`, {
      ...scope, ...detailPaging,
      sort: session ? z.enum(["startedAt", "duration", "events", "pageviews"]).optional() : z.enum(["name", "visitors", "visits", "events", "pageviews", "bounceRate", "duration"]).optional(),
    }, args => reports.details(principal, args.siteId, kind === "realtime" ? { ...args, includeImported: false } : args, kind));
  }
  register("query_session_timeline", "Read one authorized session timeline, using a sessionId returned by query_sessions_details.", {
    ...scope, sessionId: z.string().min(1).max(200),
  }, args => reports.sessionTimeline(principal, args.siteId, args));
  register("query_explore", "Read a single forward/backward journey expansion from raw events; never returns other dashboard cards. Imported aggregates cannot supply journeys.", {
    ...scope, journey: journeyQuery,
  }, args => reports.explore(principal, args.siteId, args));
  if (retention) {
    const retentionEvent = z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("any") }),
      z.object({ kind: z.literal("pageview"), pathname: z.string().min(1).max(2000).optional() }),
      z.object({ kind: z.literal("event"), name: z.string().min(1).max(200) }),
      z.object({ kind: z.literal("goal"), goalId: z.string().min(1).max(200) }),
    ]);
    register("query_retention", "Read a cohort retention matrix (day, week or month) for an authorized site. Reports whether the site uses cookieless daily hashes or persistent browser anonymous IDs.", {
      ...cardRange,
      interval: z.enum(["day", "week", "month"]).default("day"),
      maxBuckets: z.number().int().min(1).max(30).optional(),
      cohortEvent: retentionEvent.optional(),
      returnEvent: retentionEvent.optional(),
      filters: reportFilters.optional(),
      includeImported: z.boolean().default(true),
    }, args => retention.query(principal, args.siteId, args, false));
  }
  register("query_web_vitals", "Read Web Vitals field data from real visits only: p75, good / needs-improvement / poor counts and sample counts for LCP, INP, CLS, FCP and TTFB (milliseconds; CLS is unitless). p75 and rating are null below minSamples: say there is not enough data, never estimate. Set interval for a p75 trend. Safari and Firefox do not report every metric, and imported history has none. Rank one metric with the query_web_vitals_* tools.", {
    ...cardRange,
    interval: z.enum(["hour", "day", "month"]).optional(),
    filters: reportFilters.optional(),
  }, args => reports.webVitals(principal, args.siteId, args));
  for (const [dimension, path] of Object.entries(webVitalCardPaths)) {
    register("query_" + path.slice("/reports/".length).replaceAll(/[-/]/g, "_"), `Rank one Web Vitals metric by ${dimension} only: p75, rating counts and samples per row. Rows with fewer samples than minSamples have a null p75 and are listed last.`, {
      ...cardRange,
      filters: reportFilters.optional(),
      metric: z.enum([...webVitalNames]).default("LCP"),
      sort: z.enum([...webVitalSorts]).default("p75").describe("p75 desc lists the slowest first."),
      direction: z.enum(["asc", "desc"]).default("desc"),
      limit: z.number().int().min(1).max(100).default(25), offset: z.number().int().min(0).max(10000).default(0), search: z.string().max(200).default(""),
    }, args => reports.webVitalsBreakdown(principal, args.siteId, args, dimension as keyof typeof webVitalCardPaths));
  }
  register("query_errors", "Read JavaScript errors visitors hit, grouped into issues by fingerprint: message, type, origin class (own, third-party, inline, unknown), latest release, occurrences, affected visitors, first and last seen in the range and a 24-slice trend, plus totals and a count of filtered noise (browser extensions, cross-origin \"Script error.\"), which is never an issue. Real visits only; imported history has none; empty unless the site enabled error tracking. Use query_error_issue with a fingerprint for frames and breakdowns.", {
    ...cardRange,
    filters: reportFilters.optional(),
    sort: z.enum([...errorSorts]).default("occurrences"),
    direction: z.enum(["asc", "desc"]).default("desc"),
    limit: z.number().int().min(1).max(100).default(25), offset: z.number().int().min(0).max(10000).default(0), search: z.string().max(200).default(""),
    release: z.string().max(400).default("").describe("Only errors of this release; empty for all."),
    origin: z.enum(["", ...errorIssueOrigins] as [string, ...string[]]).default("").describe("Only errors from this script origin class; empty for all."),
  }, args => reports.errors(principal, args.siteId, args));
  register("query_error_issue", "Read one JavaScript error issue by the fingerprint query_errors returned: the top stack frames of the latest occurrence, breakdowns by page, browser, OS, device and release, the latest occurrences (each with a sessionId for query_session_timeline) and its trend.", {
    ...cardRange,
    fingerprint: z.string().regex(/^[0-9a-f]{16}$/),
    filters: reportFilters.optional(),
  }, args => reports.errorIssue(principal, args.siteId, args));
  register("query_bots", "Read retained bot traffic only. Search and pagination are supported; analytics filters do not apply.", {
    ...cardRange, search: z.string().max(200).optional(), limit: z.number().int().min(1).max(100).default(25), offset: z.number().int().min(0).max(10000).default(0),
  }, args => reports.bots(principal, args.siteId, args));
  register("query_ai_crawlers", "Read AI crawler requests metered from the site's server-side request log (not visits, never counted in human metrics): requests over time by operator, bots with their purpose (training, search, assistant, other) and verified count, most-crawled pages and the HTTP status mix. Retained 30 days. Empty unless the site ships crawl records to POST /api/v1/crawls; say so rather than estimating. Analytics filters do not apply.", {
    ...cardRange,
  }, args => reports.crawls(principal, args.siteId, args));
  register("query_current_visitors", "Read only current visitors over the last five minutes with optional analytics filters. Returns observation time and boundaries; native events only.", {
    siteId: cardRange.siteId, filters: reportFilters.optional(),
  }, async args => {
    const end = Date.now(), site = requireSite(args.siteId);
    const value = await reports.currentVisitors(principal, args.siteId, args, false, end);
    return { ...(value as object), observedAt: end, start: end - 300000, end, timezone: site.timezone, windowMinutes: 5 };
  });
  register("query_realtime_overview", "Read realtime metrics and minute trend only. Call query_realtime_activity or ranking tools separately with these boundaries. Native events only.", {
    siteId: cardRange.siteId, windowMinutes: z.union([z.literal(5), z.literal(30)]).default(30), filters: reportFilters.optional(),
  }, async args => {
    const end = Date.now(), start = end - args.windowMinutes * 60000, site = requireSite(args.siteId);
    const overview = await reports.overviewCard(principal, args.siteId, { start, end, filters: args.filters, interval: "minute", includeImported: false });
    return { ...(overview as object), observedAt: end, start, end, timezone: site.timezone, windowMinutes: args.windowMinutes };
  });
}
