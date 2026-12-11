import { HttpError, isBoardSiteWidget, validFunnel, statsMetrics, type Site } from "@evumi/shared";
import { getBoard, listBoards, listSegments, siteAnnotations, siteGoals } from "@evumi/db";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ReportService } from "./reports";
import { userPrincipal } from "./report-principal";
import { registerReportTools } from "./mcp-reports";
import type { ServerServices } from "./index";
import { reportFilters, requireReportRange } from "./mcp-query";
import { seoQueryShape } from "./seo-query";
import { AnalyticsQueryService, queryLimits } from "./analytics-query";

export type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
export type ToolRunner = (action: () => unknown) => Promise<ToolResult>;

/** Runs a read-only tool body: JSON text within the response budget, or a short error that never leaks internals. */
export const analyticsResult: ToolRunner = async (action) => {
  try {
    const data = await action();
    const text = JSON.stringify(data);
    if (Buffer.byteLength(text) > queryLimits.maxResponseBytes) throw new HttpError(413, "Response exceeds the budget; narrow the query");
    return { content: [{ type: "text" as const, text }] };
  } catch (error) {
    return {
      isError: true,
      content: [{ type: "text" as const, text: error instanceof HttpError && error.status < 500 ? error.message : "Unable to read analytics" }],
    };
  }
};

export type AnalyticsToolContext = {
  services: ServerServices;
  userId: string;
  /** Site ids the principal may read; every tool checks its siteId argument against them. */
  permitted: string[];
  /** Resolves a site for the principal or throws; the only way a tool reaches site data. */
  requireSite: (id: string) => Site;
  result: ToolRunner;
  /** Cancels in-flight report and query work when the caller goes away. */
  signal: AbortSignal;
};

/**
 * The read-only analytics tools, registered once for every surface: the MCP endpoint (under an
 * OAuth grant) and the in-app assistant (under the signed-in member, for one site). Authorization
 * is the caller's `requireSite`/`permitted`; nothing here widens it.
 */
export function registerAnalyticsTools(server: McpServer, ctx: AnalyticsToolContext) {
  const { services, userId, permitted, requireSite, result, signal } = ctx;
  const { db, analytics } = services;
  const reports = new ReportService(db, analytics).forRequest(signal);
  const queries = new AnalyticsQueryService(db, analytics);
  const range = {
    siteId: z.string().min(1),
    start: z.number().int().nonnegative().describe("Inclusive UTC epoch milliseconds; resolve calendar dates in the site timezone."),
    end: z.number().int().positive().describe("Exclusive UTC epoch milliseconds. Maximum range 366 days."),
  };
  const annotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  const statsShape = {
    metrics: z.array(z.enum(statsMetrics)).min(1).max(statsMetrics.length),
    dimensions: z.array(z.string().max(212)).max(9).default([]).describe("Use get_analytics_capabilities. Property dimensions: event:props:<key>."),
    date_range: z.union([z.enum(["day", "24h", "7d", "28d", "30d", "91d", "month", "6mo", "12mo", "year", "all"]), z.tuple([z.string().max(35), z.string().max(35)])]).describe("Stats v2 dates/timestamps are inclusive. At most 366 days; explicit dates use site timezone."),
    filters: z.array(z.unknown()).max(100).default([]).describe('Stats v2 nested filters, e.g. ["is","visit:country",["CN"]]. AND/OR/NOT/has_done/has_not_done supported; no SQL. Top-level ["is","segment",[id]] applies a saved segment from list_segments.'),
    order_by: z.array(z.tuple([z.string(), z.enum(["asc", "desc"])] )).optional(),
    include: z.object({ imports: z.boolean().optional(), time_labels: z.boolean().optional() }).optional(),
    pagination: z.object({ limit: z.number().int().min(1).max(1000).default(100), offset: z.number().int().min(0).max(1000000).default(0) }).optional(),
  };
  server.registerTool("get_analytics_capabilities", { description: "Discover supported analytical metrics, dimensions, filters, source boundaries, units and limits for an authorized site.", inputSchema: { siteId: z.string() }, annotations }, ({siteId}) => result(() => { requireSite(siteId); const capabilities=queries.capabilities(userId, siteId);return {...capabilities,seo:{...capabilities.seo,...services.google.reportStatus(userId,siteId)}}; }));
  server.registerTool("query_analytics", { description: "Query Stats v2 with multiple dimensions, nested filters, ordering and pagination. Uses the same validation and calculations as /api/v2/query. Never sum unique visitors across groups as deduplicated people.", inputSchema: { siteId: z.string(), ...statsShape }, annotations }, args => result(() => { requireSite(args.siteId); return queries.query(userId, args.siteId, args, signal); }));
  server.registerTool("compare_analytics", { description: "Compare metric totals or dimension groups against the previous comparable period or an explicit inclusive date range. Today compares equal elapsed time; complete days compare calendar days. No time dimensions; at most 1000 groups in either period. Bounce changes use percentage points; unavailable and zero baselines stay explicit.", inputSchema: { siteId: z.string(), ...statsShape, comparison: z.tuple([z.string().max(35), z.string().max(35)]).optional() }, annotations }, args => result(() => { requireSite(args.siteId); return queries.compare(userId, args.siteId, args, args.comparison, signal); }));
  server.registerTool("list_dimension_values", { description: "Discover dimension values in the authorized range and filters, ordered by visitors; searchable and paginated. For custom properties first use list_report_properties. Time dimensions are not value selectors.", inputSchema: { siteId: z.string(), date_range: statsShape.date_range, dimension: z.string().max(212), search: z.string().max(200).optional(), filters: statsShape.filters, pagination: statsShape.pagination }, annotations }, args => result(() => {
    requireSite(args.siteId);
    if (args.dimension.startsWith("time")) throw new HttpError(400, "Time dimensions are not value selectors");
    const filters = [...args.filters];
    if (args.search) filters.push(["contains", args.dimension, [args.search]]);
    return queries.query(userId, args.siteId, { ...args, filters, metrics: ["visitors"], dimensions: [args.dimension] }, signal);
  }));
  server.registerTool(
    "list_sites",
    {
      description:
        "List authorized sites and their IDs, domains and reporting timezones.",
      inputSchema: {},
      annotations,
    },
    () =>
      result(() =>
        permitted.flatMap((id) => {
          try {
            const s = requireSite(id);
            return [
              {
                id: s.id,
                name: s.name,
                domain: s.domain,
                timezone: s.timezone,
              },
            ];
          } catch {
            return [];
          }
        }),
      ),
  );
  registerReportTools(server, reports, userId, requireSite, result, services.retention?.forRequest(signal));
  server.registerTool(
    "list_goals",
    {
      description: "List conversion goals for an authorized site.",
      inputSchema: { siteId: z.string() },
      annotations,
    },
    ({ siteId }) =>
      result(() => {
        requireSite(siteId);
        return siteGoals(db, siteId);
      }),
  );
  server.registerTool(
    "list_segments",
    {
      description:
        "List saved segments (named filter sets) visible to you on an authorized site: the site's shared segments and your personal ones. Apply one with the report filter {dimension:\"segment\",operator:\"is\",values:[id]} or the Stats filter [\"is\",\"segment\",[id]].",
      inputSchema: { siteId: z.string() },
      annotations,
    },
    ({ siteId }) =>
      result(() => {
        requireSite(siteId);
        return listSegments(db, userId, siteId).map(({ id, name, type, filters, updatedAt }) => ({ id, name, type, filters, updatedAt }));
      }),
  );
  // Boards are team-wide; this connection sees the teams of its authorized sites, and of a
  // board only the widgets whose site it was granted. A board holds no data: each widget is
  // read through the report tools, which check the site again.
  const boardTeams = () => new Set(permitted.flatMap((id) => { try { return [requireSite(id).teamId]; } catch { return []; } }));
  server.registerTool(
    "list_boards",
    {
      description:
        "List boards (saved pages of report widgets) visible to you in the teams of the authorized sites: team boards and your personal ones. Read one with get_board.",
      inputSchema: {},
      annotations,
    },
    () =>
      result(() =>
        [...boardTeams()].flatMap((teamId) => {
          try {
            return listBoards(db, userId, teamId).map(({ id, name, visibility, widgetCount, updatedAt }) => ({ id, teamId, name, visibility, widgetCount, updatedAt }));
          } catch {
            return [];
          }
        }),
      ),
  );
  server.registerTool(
    "get_board",
    {
      description:
        "Read a board's default date range and widgets (which report each one shows, for which site, with which filters). Only widgets for sites authorized for this connection are returned; omittedWidgets counts the rest. A board stores no numbers: query each widget with the report tools.",
      inputSchema: { boardId: z.string().min(1).max(64) },
      annotations,
    },
    ({ boardId }) =>
      result(() => {
        const board = getBoard(db, userId, boardId);
        if (!boardTeams().has(board.teamId)) throw new HttpError(404, "Board not found");
        const readable = new Set(board.sites.map((site) => site.id));
        const widgets = board.definition.widgets.filter((widget) => !isBoardSiteWidget(widget) || (permitted.includes(widget.siteId) && readable.has(widget.siteId)));
        return {
          id: board.id, teamId: board.teamId, name: board.name, visibility: board.visibility, range: board.definition.range,
          widgets, omittedWidgets: board.definition.widgets.length - widgets.length,
        };
      }),
  );
  server.registerTool(
    "list_annotations",
    {
      description:
        "List chart annotations (releases, campaigns, outages marked on the trend chart) for an authorized site, newest first, optionally within [start, end). Use them to explain changes in a trend. localTime is in the site timezone.",
      inputSchema: {
        siteId: z.string(),
        start: z.number().int().nonnegative().optional().describe("Inclusive UTC epoch milliseconds."),
        end: z.number().int().positive().optional().describe("Exclusive UTC epoch milliseconds."),
        limit: z.number().int().min(1).max(1000).default(100),
      },
      annotations,
    },
    ({ siteId, start, end, limit }) =>
      result(() => {
        const site = requireSite(siteId);
        const time = new Intl.DateTimeFormat("sv-SE", { timeZone: site.timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
        const page = siteAnnotations(db, site.id, { start, end, limit });
        return {
          timezone: site.timezone,
          hasMore: page.hasMore,
          annotations: page.annotations.map((a) => ({
            id: a.id, timestamp: a.timestamp, localTime: time.format(a.timestamp), text: a.text, source: a.source, createdBy: a.creator.name,
          })),
        };
      }),
  );
  server.registerTool(
    "list_funnels",
    {
      description:
        "List saved conversion funnels and their step definitions.",
      inputSchema: { siteId: z.string() },
      annotations,
    },
    ({ siteId }) =>
      result(() => {
        requireSite(siteId);
        return db.funnels(userId, siteId);
      }),
  );
  server.registerTool(
    "query_funnel",
    {
      description:
        "Calculate a saved funnel or a temporary definition (2–8 steps, mode sequential/strict/flexible, counting sessions/visitors, windowMinutes 0/5/15/30/60). Steps have name, kind page/event, value, match exact/prefix/glob, optional condition and scrollThreshold. Native events only; never saves the temporary definition.",
      inputSchema: { ...range, funnelId: z.string().optional(), definition: z.record(z.string(), z.unknown()).optional(), filters: reportFilters.optional() },
      annotations,
    },
    (args) =>
      result(() => {
        requireSite(args.siteId);
        requireReportRange(args);
        if (!!args.funnelId === !!args.definition) throw new HttpError(400, "Supply exactly one of funnelId or definition");
        const funnel = args.funnelId ? db
          .funnels(userId, args.siteId)
          .find((f) => f.id === args.funnelId) : { definition: validFunnel(args.definition) };
        if (!funnel) throw new HttpError(404, "Funnel not found");
        return reports.funnel(userPrincipal(userId), args.siteId, {
          ...args,
          includeImported: false,
          definition: funnel.definition,
        });
      }),
  );
  server.registerTool(
    "get_seo_status",
    {
      description: "Check whether Search Console is connected for an authorized site and which property it uses. Does not return Google credentials or start authorization.",
      inputSchema: { siteId: z.string().min(1) },
      annotations,
    },
    ({ siteId }) => result(() => {
      requireSite(siteId);
      return services.google.reportStatus(userId, siteId);
    }),
  );
  const { dimension: _dimension, search: _search, limit: _limit, offset: _offset, ...seoOverviewShape } = seoQueryShape;
  server.registerTool("query_seo_overview", {
    description: "Read Search Console summary and daily trend only. Dates are inclusive America/Los_Angeles calendar dates. Requires a connected property; Google finalized data may lag.",
    inputSchema: { siteId: z.string().min(1), ...seoOverviewShape },
    annotations: { ...annotations, openWorldHint: true },
  }, args => result(() => {
    requireSite(args.siteId);
    return services.google.reportOverview(userId, args.siteId, args);
  }));
  const { dimension: _seoDimension, ...seoBreakdownShape } = seoQueryShape;
  for (const [name, dimension] of Object.entries({ queries: "query", pages: "page", countries: "country", devices: "device", search_appearance: "searchAppearance" } as const)) {
    server.registerTool(`query_seo_${name}`, {
      description: `Read only Search Console ${dimension} rows with search, filters and pagination. Dates are inclusive America/Los_Angeles dates. Country filters use ISO alpha-3. Does not recalculate summary or trend; retains the site's hostname restriction.`,
      inputSchema: { siteId: z.string().min(1), ...seoBreakdownShape },
      annotations: { ...annotations, openWorldHint: true },
    }, args => result(() => {
      requireSite(args.siteId);
      return services.google.reportBreakdown(userId, args.siteId, args, dimension);
    }));
  }
}
