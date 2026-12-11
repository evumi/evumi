import { listSegments, siteAnnotations, siteGoals } from "@evumi/db";
import {
  errorIssueOrigins,
  errorSorts,
  HttpError,
  statsMetrics,
  validFunnel,
  webVitalDimensions,
  webVitalNames,
  webVitalSorts,
  type Site,
} from "@evumi/shared";
import { z } from "zod";
import type { ServerServices } from "../../index";
import { AnalyticsQueryService, queryLimits } from "../../analytics-query";
import { journeyQuery } from "../../mcp-query";
import { userPrincipal } from "../../report-principal";
import { ReportService } from "../../reports";
import type { AiToolSpec } from "../provider";
import {
  askDateRangeSchema,
  askFiltersSchema,
  capHeadTail,
  resolveAskDateRange,
  toReportFilters,
  toStatsFilters,
  type AskContext,
  type AskDateRange,
  type AskFilter,
  type ResolvedAskDateRange,
} from "./dates-filters";

export type AskView = {
  table?: { columns: string[]; rows: (string | number | null)[][]; total: number };
  series?: { metric: string; points: { x: string; y: number }[] };
};

export type AskToolOutcome = {
  text: string;
  isError: boolean;
  view?: AskView;
  truncated?: boolean;
};

export type AskToolDefinition<TInput extends z.ZodObject<any> = z.ZodObject<any>> = {
  name: string;
  description: string;
  inputSchema: TInput;
  usesDuckDb: boolean | ((args: z.infer<TInput>) => boolean);
  execute(args: z.infer<TInput>): Promise<unknown>;
  toView?: (args: z.infer<TInput>, data: unknown) => AskView | undefined;
};

const SEO_TIMEZONE = "America/Los_Angeles";

function periodMeta(range: ResolvedAskDateRange, timezone = range.timezone) {
  return {
    from: range.from,
    to: range.to,
    timezone,
    ...(range.clamped
      ? {
          clamped: true,
          note: `Dashboard period exceeded the ${range.clamped.maxDays}-day tool cap; queried the most recent ${range.days} days (${range.from} to ${range.to}). Mention this window cap to the user.`,
        }
      : {}),
  };
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

const MAX_VIEW_ROWS = 10;
const MAX_VIEW_COLUMNS = 6;
const MAX_VIEW_POINTS = 120;
const MAX_CELL = 80;
const PREFERRED_SERIES_METRICS = ["visitors", "pageviews", "visits", "events", "count"];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function cell(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") return value.length > MAX_CELL ? `${value.slice(0, MAX_CELL - 1)}…` : value;
  if (typeof value === "boolean") return String(value);
  if (isRecord(value) && typeof value.value === "number" && typeof value.currency === "string") {
    return `${value.currency} ${value.value}`;
  }
  if (isRecord(value) && typeof value.total === "number" && typeof value.currency === "string") {
    return `${value.currency} ${value.total}`;
  }
  if (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((v) => isRecord(v) && typeof v.total === "number" && typeof v.currency === "string")
  ) {
    return cell(value.map((v) => `${v.currency} ${v.total}`).join(", "));
  }
  return null;
}

function seriesView(series: unknown): AskView["series"] | undefined {
  if (!Array.isArray(series) || series.length < 2 || !series.every(isRecord)) return undefined;
  const first = series[0]!;
  const key =
    PREFERRED_SERIES_METRICS.find((k) => typeof first[k] === "number") ??
    Object.keys(first).find((k) => k !== "date" && typeof first[k] === "number");
  const label = ["date", "time", "hour", "x", "bucket"].find((k) => typeof first[k] === "string");
  if (!key || !label) return undefined;
  const step = Math.max(1, Math.ceil(series.length / MAX_VIEW_POINTS));
  return {
    metric: key,
    points: series
      .filter((_, i) => i % step === 0)
      .map((p) => ({ x: String(p[label]), y: typeof p[key] === "number" ? (p[key] as number) : 0 })),
  };
}

function tableFromRows(rows: Record<string, unknown>[], preferredColumns?: string[]): AskView["table"] | undefined {
  if (!rows.length) return undefined;
  const first = rows[0]!;
  const columns = (
    preferredColumns
      ? preferredColumns.filter((c) =>
          rows.some((r) => c in r && r[c] !== undefined && (!Array.isArray(r[c]) || r[c].length > 0)),
        )
      : Object.keys(first).filter(
          (k) => ["string", "number", "boolean"].includes(typeof first[k]) || first[k] === null,
        )
  ).slice(0, MAX_VIEW_COLUMNS);
  if (!columns.length) return undefined;
  return {
    columns,
    total: rows.length,
    rows: rows.slice(0, MAX_VIEW_ROWS).map((r) => columns.map((c) => cell(r[c]))),
  };
}

function statsResultView(args: Record<string, unknown>, data: unknown): AskView | undefined {
  if (!isRecord(data) || !Array.isArray(data.results) || !data.results.length) return undefined;
  const rows = data.results.filter(
    (r): r is { dimensions: unknown[]; metrics: unknown[]; previous?: unknown[] | null } =>
      isRecord(r) && Array.isArray(r.dimensions) && Array.isArray(r.metrics),
  );
  if (!rows.length) return undefined;
  const query = (isRecord(data.query) ? data.query : args) as Record<string, unknown>;
  const dims = Array.isArray(query.dimensions)
    ? query.dimensions.map(String)
    : Array.isArray(data.dimensions)
      ? data.dimensions.map(String)
      : [];
  const mets = Array.isArray(query.metrics)
    ? query.metrics.map(String)
    : Array.isArray(data.metrics)
      ? data.metrics.map(String)
      : [];
  const view: AskView = {};
  const dimCount = rows[0]!.dimensions.length;
  const metCount = rows[0]!.metrics.length;
  const width = Math.min(dimCount + metCount, MAX_VIEW_COLUMNS);
  if (width > 0) {
    const columns = Array.from({ length: width }, (_, i) =>
      i < dimCount ? dims[i] ?? `dimension ${i + 1}` : mets[i - dimCount] ?? `metric ${i + 1}`,
    );
    view.table = {
      columns,
      total: rows.length,
      rows: rows.slice(0, MAX_VIEW_ROWS).map((r) => [...r.dimensions, ...r.metrics].slice(0, width).map(cell)),
    };
  }
  if (
    dims.length === 1 &&
    dimCount === 1 &&
    dims[0]?.startsWith("time") &&
    rows.length > 1 &&
    typeof rows[0]!.metrics[0] === "number"
  ) {
    const step = Math.max(1, Math.ceil(rows.length / MAX_VIEW_POINTS));
    view.series = {
      metric: mets[0] ?? "value",
      points: rows
        .filter((_, i) => i % step === 0)
        .map((r) => ({ x: String(r.dimensions[0]), y: typeof r.metrics[0] === "number" ? r.metrics[0] : 0 })),
    };
  }
  return view.table || view.series ? view : undefined;
}

/** Generic view builder kept exported for unit tests and structured tool results. */
export function askView(args: unknown, data: unknown): AskView | undefined {
  if (!isRecord(data)) return undefined;
  const stats = statsResultView(isRecord(args) ? args : {}, data);
  if (stats) return stats;
  const view: AskView = {};
  const series = seriesView(data.series);
  if (series) view.series = series;
  const list = Object.entries(data).find(
    ([k, v]) => k !== "series" && Array.isArray(v) && v.length > 0 && v.every(isRecord),
  );
  if (list) {
    const table = tableFromRows(list[1] as Record<string, unknown>[]);
    if (table) view.table = table;
  }
  return view.table || view.series ? view : undefined;
}

function zodMessage(error: z.ZodError) {
  return (
    "Invalid arguments: " +
    error.issues
      .slice(0, 4)
      .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
      .join("; ")
      .slice(0, 400)
  );
}

function toJsonSchema(schema: z.ZodObject<any>): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  delete json.$schema;
  return { type: "object", ...json };
}

const dateFilterShape = {
  date_range: askDateRangeSchema.optional(),
  filters: askFiltersSchema.optional(),
  use_dashboard_filters: z
    .boolean()
    .default(false)
    .describe("When true, also apply the active dashboard filters from <dashboard_context>."),
};

const retentionEventSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("any") }),
  z.object({ kind: z.literal("pageview"), pathname: z.string().min(1).max(2000).optional() }),
  z.object({ kind: z.literal("event"), name: z.string().min(1).max(200) }),
  z.object({ kind: z.literal("goal"), goalId: z.string().min(1).max(200) }),
]);

const seoFilterSchema = z.object({
  dimension: z.enum(["query", "page", "country", "device", "searchAppearance"]),
  operator: z.enum(["equals", "notEquals", "contains", "notContains", "includingRegex", "excludingRegex"]),
  expression: z.string().min(1).max(2000),
});

export type CreateAskToolsOptions = {
  services: ServerServices;
  userId: string;
  site: Site;
  context: AskContext;
  signal: AbortSignal;
  maxResultChars: number;
  now?: number;
};

/**
 * Curated, single-site tool registry for Ask.
 * Calls Evumi's domain services directly with one unified date_range and filter contract,
 * fixed to the authorized site in closure, and never exposes per-visit records or session IDs.
 */
export function createAskTools(options: CreateAskToolsOptions) {
  const { services, userId, site, context, signal, maxResultChars } = options;
  const now = options.now ?? Date.now();
  const { db, analytics } = services;
  const principal = userPrincipal(userId);
  const reports = new ReportService(db, analytics).forRequest(signal);
  const queries = new AnalyticsQueryService(db, analytics);
  const retention = services.retention?.forRequest(signal);
  const seoStatus = services.google.reportStatus(userId, site.id);
  const seoReady = Boolean(seoStatus.connected && seoStatus.property);

  const resolveRange = (range: AskDateRange | undefined) =>
    resolveAskDateRange(range, site.timezone, context, now);
  const resolveReportFilters = (filters: AskFilter[] | undefined, useDashboard: boolean | undefined) =>
    toReportFilters(filters, useDashboard, context);
  const resolveStatsFilters = (
    filters: AskFilter[] | undefined,
    useDashboard: boolean | undefined,
    advanced?: unknown[],
  ) => toStatsFilters(db, userId, site, filters, useDashboard, context, advanced);

  const tools = new Map<string, AskToolDefinition<any>>();
  const add = <T extends z.ZodObject<any>>(tool: AskToolDefinition<T>) => {
    tools.set(tool.name, tool);
  };

  /* 1. Site overview, trend and realtime summary */
  add({
    name: "get_site_overview",
    description:
      'Read headline traffic metrics for this site: mode="totals" for totals + history coverage, mode="trend" for totals + time series (optional interval), or mode="realtime" for live visitors over the last 5 or 30 minutes (native events only).',
    usesDuckDb: true,
    inputSchema: z.object({
      mode: z.enum(["totals", "trend", "realtime"]).default("trend"),
      ...dateFilterShape,
      interval: z.enum(["minute", "hour", "day", "month"]).optional(),
      include_imported: z.boolean().default(true),
      window_minutes: z.union([z.literal(5), z.literal(30)]).default(5).describe("Only for mode=realtime."),
    }),
    async execute(args) {
      const filters = resolveReportFilters(args.filters, args.use_dashboard_filters);
      if (args.mode === "realtime") {
        const end = Date.now();
        if (args.window_minutes === 5) {
          const current = await reports.currentVisitors(principal, site.id, { filters }, false, end);
          return { ...(current as object), observedAt: end, windowMinutes: 5, timezone: site.timezone };
        }
        const start = end - 30 * 60_000;
        const overview = await reports.overviewCard(principal, site.id, {
          start,
          end,
          filters,
          interval: "minute",
          includeImported: false,
        });
        return { ...(overview as object), observedAt: end, windowMinutes: 30, timezone: site.timezone };
      }
      const range = resolveRange(args.date_range);
      const scope = {
        start: range.start,
        end: range.end,
        interval: args.interval,
        includeImported: args.include_imported,
        filters,
      };
      const data =
        args.mode === "totals"
          ? await reports.overviewMetrics(principal, site.id, scope)
          : await reports.overviewCard(principal, site.id, scope);
      return { period: periodMeta(range), ...(data as object) };
    },
    toView: (_args, data) => {
      if (!isRecord(data)) return undefined;
      const series = seriesView(data.series);
      return series ? { series } : undefined;
    },
  });

  /* 2. Multi-dimensional analytics query (replaces 21 breakdown cards + property values + details) */
  add({
    name: "query_analytics",
    description:
      "Primary analytical query over metrics, dimensions (sources, channels, referrers, UTM, pages, entry/exit pages, hostnames, countries, regions, cities, devices, browsers, OS, events, custom event:props:<key>, and time:hour/day/week/month), filters, ordering and pagination. Never sum unique visitors across groups as deduplicated people.",
    usesDuckDb: true,
    inputSchema: z.object({
      metrics: z.array(z.enum(statsMetrics)).min(1).max(statsMetrics.length),
      dimensions: z.array(z.string().max(212)).max(9).default([]),
      ...dateFilterShape,
      advanced_filters: z
        .array(z.unknown())
        .max(50)
        .optional()
        .describe('Optional Stats v2 nested filter tuples for OR/NOT/has_done/has_not_done, e.g. ["or", [["is","visit:country",["US"]], ["is","visit:country",["GB"]]]].'),
      order_by: z.array(z.tuple([z.string(), z.enum(["asc", "desc"])])).optional(),
      include_imported: z.boolean().default(true),
      time_labels: z.boolean().optional(),
      limit: z.number().int().min(1).max(500).default(25),
      offset: z.number().int().min(0).max(100_000).default(0),
    }),
    async execute(args) {
      const range = resolveRange(args.date_range);
      const filters = resolveStatsFilters(args.filters, args.use_dashboard_filters, args.advanced_filters);
      const res = await queries.query(
        userId,
        site.id,
        {
          metrics: args.metrics,
          dimensions: args.dimensions,
          date_range: range.statsDateRange,
          filters,
          order_by: args.order_by,
          include: { imports: args.include_imported, ...(args.time_labels ? { time_labels: true } : {}) },
          pagination: { limit: args.limit, offset: args.offset },
        },
        signal,
      );
      return { period: periodMeta(range), ...res };
    },
    toView: (args, data) => statsResultView(args, data),
  });

  /* 3. Period-over-period comparison */
  add({
    name: "compare_analytics",
    description:
      "Compare metric totals or dimension groups against the immediately preceding comparable period or an explicit comparison [from, to] inclusive date range. No time dimensions; bounce changes are in percentage points; missing/zero baselines remain explicit.",
    usesDuckDb: true,
    inputSchema: z.object({
      metrics: z.array(z.enum(statsMetrics)).min(1).max(statsMetrics.length),
      dimensions: z.array(z.string().max(212)).max(4).default([]),
      ...dateFilterShape,
      comparison: z
        .tuple([
          z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD"),
          z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD"),
        ])
        .optional()
        .describe("Optional explicit inclusive comparison date range [from, to] in site timezone; omit for previous comparable period."),
      advanced_filters: z.array(z.unknown()).max(50).optional(),
      order_by: z.array(z.tuple([z.string(), z.enum(["asc", "desc"])])).optional(),
      include_imported: z.boolean().default(true),
      limit: z.number().int().min(1).max(200).default(25),
      offset: z.number().int().min(0).max(10_000).default(0),
    }),
    async execute(args) {
      const range = resolveRange(args.date_range);
      const comparisonRange = args.comparison ? resolveRange(args.comparison) : undefined;
      const filters = resolveStatsFilters(args.filters, args.use_dashboard_filters, args.advanced_filters);
      const res = await queries.compare(
        userId,
        site.id,
        {
          metrics: args.metrics,
          dimensions: args.dimensions,
          date_range: range.statsDateRange,
          filters,
          order_by: args.order_by,
          include: { imports: args.include_imported },
          pagination: { limit: args.limit, offset: args.offset },
        },
        comparisonRange?.statsDateRange,
        signal,
      );
      return {
        period: periodMeta(range),
        ...(comparisonRange ? { comparisonPeriod: { from: comparisonRange.from, to: comparisonRange.to } } : {}),
        ...res,
      };
    },
    toView: (args, data) => statsResultView(args, data),
  });

  /* 4. Discover values for a dimension before filtering */
  add({
    name: "list_dimension_values",
    description:
      "Search or list top values of a Stats dimension (e.g. visit:source, event:page, visit:country, event:name, or event:props:<key>) ordered by visitors.",
    usesDuckDb: true,
    inputSchema: z.object({
      dimension: z.string().min(1).max(212),
      ...dateFilterShape,
      search: z.string().max(200).optional(),
      limit: z.number().int().min(1).max(100).default(25),
      offset: z.number().int().min(0).max(10_000).default(0),
    }),
    async execute(args) {
      if (args.dimension.startsWith("time")) throw new HttpError(400, "Time dimensions are not value selectors");
      const range = resolveRange(args.date_range);
      const filters = resolveStatsFilters(args.filters, args.use_dashboard_filters);
      if (args.search) filters.push(["contains", args.dimension, [args.search]]);
      const res = await queries.query(
        userId,
        site.id,
        {
          metrics: ["visitors"],
          dimensions: [args.dimension],
          date_range: range.statsDateRange,
          filters,
          pagination: { limit: args.limit, offset: args.offset },
        },
        signal,
      );
      return { period: periodMeta(range), ...res };
    },
    toView: (args, data) => statsResultView({ dimensions: [args.dimension], metrics: ["visitors"] }, data),
  });

  /* 5. Consolidated metadata discovery (goals, segments, funnels, properties, capabilities) */
  add({
    name: "get_site_metadata",
    description:
      'Discover configured goals, saved segments, saved funnels, available custom event property keys, or analytical capabilities for this site in one call. Prefer passing only the sections you need in "include".',
    usesDuckDb: (args) => Array.isArray(args.include) && args.include.includes("properties"),
    inputSchema: z.object({
      include: z
        .array(z.enum(["goals", "segments", "funnels", "properties", "capabilities"]))
        .min(1)
        .max(5)
        .default(["goals", "segments", "funnels"]),
      ...dateFilterShape,
    }),
    async execute(args) {
      const want = new Set(args.include);
      const out: Record<string, unknown> = { timezone: site.timezone };
      if (want.has("goals")) out.goals = siteGoals(db, site.id);
      if (want.has("segments")) {
        out.segments = listSegments(db, userId, site.id).map(({ id, name, type, filters, updatedAt }) => ({
          id,
          name,
          type,
          filters,
          updatedAt,
        }));
      }
      if (want.has("funnels")) out.funnels = db.funnels(userId, site.id);
      if (want.has("properties")) {
        const range = resolveRange(args.date_range);
        const filters = resolveReportFilters(args.filters, args.use_dashboard_filters);
        out.properties = await reports.properties(principal, site.id, {
          start: range.start,
          end: range.end,
          filters,
          includeImported: true,
        });
      }
      if (want.has("capabilities")) {
        const caps = queries.capabilities(userId, site.id);
        out.capabilities = {
          metrics: caps.metrics,
          dimensions: caps.dimensions,
          units: caps.units,
          constraints: caps.constraints,
          countryCodes: caps.countryCodes,
          seoConnected: seoReady,
        };
      }
      return out;
    },
  });

  /* 6. Chart annotations (releases, campaigns, outages) */
  add({
    name: "list_annotations",
    description:
      "List chart annotations (releases, campaigns, outages marked on the trend chart) within the selected period to help explain traffic changes.",
    usesDuckDb: false,
    inputSchema: z.object({
      date_range: askDateRangeSchema.optional(),
      limit: z.number().int().min(1).max(200).default(50),
    }),
    async execute(args) {
      const range = resolveRange(args.date_range);
      const formatter = new Intl.DateTimeFormat("sv-SE", {
        timeZone: site.timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      });
      const page = siteAnnotations(db, site.id, { start: range.start, end: range.end, limit: args.limit });
      return {
        period: periodMeta(range),
        hasMore: page.hasMore,
        annotations: page.annotations.map((a) => ({
          localTime: formatter.format(a.timestamp),
          text: a.text,
          source: a.source,
        })),
      };
    },
    toView: (_args, data) => {
      if (!isRecord(data) || !Array.isArray(data.annotations) || !data.annotations.length) return undefined;
      const table = tableFromRows(data.annotations as Record<string, unknown>[], ["localTime", "text", "source"]);
      return table ? { table } : undefined;
    },
  });

  /* 7. Conversion goals */
  add({
    name: "query_goals",
    description: "Read goal conversion counts, rates and revenue for saved goals in the selected period.",
    usesDuckDb: true,
    inputSchema: z.object({
      ...dateFilterShape,
      include_imported: z.boolean().default(true),
    }),
    async execute(args) {
      const range = resolveRange(args.date_range);
      const filters = resolveReportFilters(args.filters, args.use_dashboard_filters);
      const data = await reports.goals(principal, site.id, {
        start: range.start,
        end: range.end,
        filters,
        includeImported: args.include_imported,
      });
      return { period: periodMeta(range), goals: Array.isArray(data) ? data : [] };
    },
    toView: (_args, data) => {
      if (!isRecord(data) || !Array.isArray(data.goals) || !data.goals.length) return undefined;
      const table = tableFromRows(data.goals as Record<string, unknown>[], [
        "name",
        "visitors",
        "events",
        "rate",
        "reportingRevenue",
        "revenue",
      ]);
      return table ? { table } : undefined;
    },
  });

  /* 8. Funnels */
  add({
    name: "query_funnel",
    description:
      "Calculate conversion steps for a saved funnel (supply funnel_id from get_site_metadata) or an ad-hoc 2–8 step funnel definition (never saved). Native events only.",
    usesDuckDb: true,
    inputSchema: z.object({
      ...dateFilterShape,
      funnel_id: z.string().min(1).max(200).optional(),
      definition: z.record(z.string(), z.unknown()).optional(),
    }),
    async execute(args) {
      if (Boolean(args.funnel_id) === Boolean(args.definition)) {
        throw new HttpError(400, "Supply exactly one of funnel_id or definition");
      }
      const range = resolveRange(args.date_range);
      const filters = resolveReportFilters(args.filters, args.use_dashboard_filters);
      const funnel = args.funnel_id
        ? db.funnels(userId, site.id).find((f) => f.id === args.funnel_id)
        : { definition: validFunnel(args.definition) };
      if (!funnel) throw new HttpError(404, "Funnel not found");
      const data = await reports.funnel(principal, site.id, {
        start: range.start,
        end: range.end,
        filters,
        includeImported: false,
        definition: funnel.definition,
      });
      return { period: periodMeta(range), ...(data as object) };
    },
    toView: (_args, data) => {
      if (!isRecord(data) || !Array.isArray(data.steps) || !data.steps.length) return undefined;
      const table = tableFromRows(data.steps as Record<string, unknown>[], [
        "name",
        "count",
        "rate",
        "continuation",
        "dropped",
      ]);
      return table ? { table } : undefined;
    },
  });

  /* 9. User journey exploration */
  add({
    name: "query_journey",
    description:
      "Explore forward or backward page/event paths from a starting sequence of pages or events. Native events only.",
    usesDuckDb: true,
    inputSchema: z.object({
      ...dateFilterShape,
      direction: journeyQuery.shape.direction,
      path: journeyQuery.shape.path,
    }),
    async execute(args) {
      const range = resolveRange(args.date_range);
      const filters = resolveReportFilters(args.filters, args.use_dashboard_filters);
      const data = await reports.explore(principal, site.id, {
        start: range.start,
        end: range.end,
        filters,
        includeImported: false,
        journey: { direction: args.direction, path: args.path },
      });
      return { period: periodMeta(range), ...(data as object) };
    },
  });

  /* 10. Cohort retention (when enabled) */
  if (retention) {
    add({
      name: "query_retention",
      description:
        "Read a day, week or month cohort retention matrix for this site. Always disclose the identity mode (cookieless daily hashes vs persistent browser anonymous IDs) returned in the response.",
      usesDuckDb: true,
      inputSchema: z.object({
        ...dateFilterShape,
        interval: z.enum(["day", "week", "month"]).default("day"),
        max_buckets: z.number().int().min(1).max(30).optional(),
        cohort_event: retentionEventSchema.optional(),
        return_event: retentionEventSchema.optional(),
        include_imported: z.boolean().default(true),
      }),
      async execute(args) {
        const range = resolveRange(args.date_range);
        const filters = resolveReportFilters(args.filters, args.use_dashboard_filters);
        const data = await retention.query(
          principal,
          site.id,
          {
            start: range.start,
            end: range.end,
            interval: args.interval,
            maxBuckets: args.max_buckets,
            cohortEvent: args.cohort_event,
            returnEvent: args.return_event,
            filters,
            includeImported: args.include_imported,
          },
          false,
        );
        return { period: periodMeta(range), ...(data as object) };
      },
    });
  }

  /* 11. Web Vitals (overview + trend + breakdown in one tool) */
  add({
    name: "query_web_vitals",
    description:
      "Read real-visit Web Vitals field data (LCP, INP, CLS, FCP, TTFB; ms except unitless CLS). Omit breakdown_by for overall p75, rating counts and optional p75 trend; set breakdown_by to rank one metric by page, device, browser or country. p75 is null below minSamples (20) — report insufficient data, never estimate.",
    usesDuckDb: true,
    inputSchema: z.object({
      ...dateFilterShape,
      interval: z.enum(["hour", "day", "month"]).optional().describe("Only when breakdown_by is omitted."),
      breakdown_by: z.enum([...webVitalDimensions]).optional(),
      metric: z.enum([...webVitalNames]).default("LCP").describe("Metric to rank when breakdown_by is set."),
      sort: z.enum([...webVitalSorts]).default("p75"),
      direction: z.enum(["asc", "desc"]).default("desc"),
      limit: z.number().int().min(1).max(100).default(20),
      offset: z.number().int().min(0).max(10_000).default(0),
      search: z.string().max(200).default(""),
    }),
    async execute(args) {
      const range = resolveRange(args.date_range);
      const filters = resolveReportFilters(args.filters, args.use_dashboard_filters);
      const data = args.breakdown_by
        ? await reports.webVitalsBreakdown(
            principal,
            site.id,
            {
              start: range.start,
              end: range.end,
              filters,
              metric: args.metric,
              sort: args.sort,
              direction: args.direction,
              limit: args.limit,
              offset: args.offset,
              search: args.search,
            },
            args.breakdown_by,
          )
        : await reports.webVitals(principal, site.id, {
            start: range.start,
            end: range.end,
            interval: args.interval,
            filters,
          });
      return { period: periodMeta(range), ...(data as object) };
    },
    toView: (_args, data) => {
      if (!isRecord(data)) return undefined;
      if (Array.isArray(data.rows) && data.rows.length) {
        const table = tableFromRows(data.rows as Record<string, unknown>[], [
          "name",
          "p75",
          "rating",
          "samples",
          "poor",
        ]);
        return table ? { table } : undefined;
      }
      if (Array.isArray(data.metrics) && data.metrics.length) {
        const table = tableFromRows(data.metrics as Record<string, unknown>[], [
          "metric",
          "p75",
          "rating",
          "samples",
          "poor",
        ]);
        return table ? { table } : undefined;
      }
      return undefined;
    },
  });

  /* 12. JavaScript errors (strictly aggregated; strips per-visit recent occurrences & sessionId) */
  add({
    name: "query_errors",
    description:
      "Read aggregated JavaScript error issues grouped by fingerprint (omit fingerprint) or inspect one issue's stack frames and aggregated breakdowns by page, browser, OS, device and release (supply fingerprint). Never returns individual sessions or visitor timelines; mention filtered noise counts separately.",
    usesDuckDb: true,
    inputSchema: z.object({
      ...dateFilterShape,
      fingerprint: z
        .string()
        .regex(/^[0-9a-f]{16}$/, "16-char hex fingerprint from issue list")
        .optional(),
      sort: z.enum([...errorSorts]).default("occurrences"),
      direction: z.enum(["asc", "desc"]).default("desc"),
      limit: z.number().int().min(1).max(100).default(20),
      offset: z.number().int().min(0).max(10_000).default(0),
      search: z.string().max(200).default(""),
      release: z.string().max(400).default(""),
      origin: z.enum(["", ...errorIssueOrigins] as [string, ...string[]]).default(""),
    }),
    async execute(args) {
      const range = resolveRange(args.date_range);
      const filters = resolveReportFilters(args.filters, args.use_dashboard_filters);
      if (args.fingerprint) {
        const detail = (await reports.errorIssue(principal, site.id, {
          start: range.start,
          end: range.end,
          filters,
          fingerprint: args.fingerprint,
        })) as Record<string, unknown>;
        // Allowlist projection: explicitly omit `recent` (contains per-visit sessionId & occurrence records).
        return {
          period: periodMeta(range),
          trendBuckets: detail.trendBuckets,
          issue: detail.issue,
          frames: detail.frames,
          breakdowns: detail.breakdowns,
        };
      }
      const list = await reports.errors(principal, site.id, {
        start: range.start,
        end: range.end,
        filters,
        sort: args.sort,
        direction: args.direction,
        limit: args.limit,
        offset: args.offset,
        search: args.search,
        release: args.release,
        origin: args.origin,
      });
      return { period: periodMeta(range), ...(list as object) };
    },
    toView: (_args, data) => {
      if (!isRecord(data) || !Array.isArray(data.issues) || !data.issues.length) return undefined;
      const table = tableFromRows(data.issues as Record<string, unknown>[], [
        "type",
        "message",
        "occurrences",
        "visitors",
        "origin",
      ]);
      return table ? { table } : undefined;
    },
  });

  /* 13. Retained bot traffic & AI crawler metering */
  add({
    name: "query_bots",
    description:
      'Read retained non-human traffic (excluded from human metrics, 30-day retention). kind="bots" returns detected bot visits (searchable/paginated); kind="ai_crawlers" returns server-side metered AI crawler requests by operator, bot purpose, top crawled pages and HTTP status mix.',
    usesDuckDb: true,
    inputSchema: z.object({
      kind: z.enum(["bots", "ai_crawlers"]).default("bots"),
      date_range: askDateRangeSchema.optional(),
      search: z.string().max(200).optional(),
      limit: z.number().int().min(1).max(100).default(25),
      offset: z.number().int().min(0).max(10_000).default(0),
    }),
    async execute(args) {
      const range = resolveRange(args.date_range);
      const data =
        args.kind === "ai_crawlers"
          ? await reports.crawls(principal, site.id, { start: range.start, end: range.end })
          : await reports.bots(principal, site.id, {
              start: range.start,
              end: range.end,
              search: args.search,
              limit: args.limit,
              offset: args.offset,
            });
      return { period: periodMeta(range), ...(data as object) };
    },
    toView: (args, data) => {
      if (!isRecord(data)) return undefined;
      if (args.kind === "ai_crawlers") {
        if (!Array.isArray(data.bots) || !data.bots.length || !data.bots.every(isRecord)) return undefined;
        const table = tableFromRows(data.bots as Record<string, unknown>[], [
          "bot",
          "operator",
          "purpose",
          "requests",
          "verified",
        ]);
        return table ? { table } : undefined;
      }
      if (!Array.isArray(data.rows) || !data.rows.length || !data.rows.every(isRecord)) return undefined;
      const table = tableFromRows(data.rows as Record<string, unknown>[], [
        "bot",
        "category",
        "pathname",
        "events",
        "lastSeen",
        "detector",
      ]);
      return table ? { table } : undefined;
    },
  });

  /* 14. Google Search Console SEO (conditionally registered ONLY when connected AND a property is selected) */
  if (seoReady) {
    add({
      name: "query_seo",
      description:
        'Read Google Search Console organic search metrics for this site: mode="overview" for summary + daily trend, or rank by query, page, country, device or searchAppearance. Dates follow America/Los_Angeles (Google finalized data may lag 1-2 days); SEO country filters use ISO alpha-3 (e.g. USA, CHN).',
      usesDuckDb: false,
      inputSchema: z.object({
        mode: z.enum(["overview", "query", "page", "country", "device", "searchAppearance"]).default("overview"),
        date_range: askDateRangeSchema.optional(),
        type: z.enum(["web", "image", "video", "news", "discover", "googleNews"]).default("web"),
        limit: z.number().int().min(1).max(100).default(25),
        offset: z.number().int().min(0).max(25_000).default(0),
        search: z.string().max(300).default(""),
        filters: z.array(seoFilterSchema).max(12).default([]),
      }),
      async execute(args) {
        signal.throwIfAborted();
        const range = resolveAskDateRange(args.date_range, SEO_TIMEZONE, context, now);
        const query = {
          startDate: range.from,
          endDate: range.to,
          type: args.type,
          filters: args.filters,
          ...(args.mode === "overview"
            ? {}
            : { limit: args.limit, offset: args.offset, search: args.search }),
        };
        const call =
          args.mode === "overview"
            ? services.google.reportOverview(userId, site.id, query)
            : services.google.reportBreakdown(userId, site.id, query, args.mode);
        const data = await raceAbort(call, signal);
        return { period: periodMeta(range, SEO_TIMEZONE), ...(data as object) };
      },
      toView: (args, data) => {
        if (!isRecord(data)) return undefined;
        const view: AskView = {};
        if (Array.isArray(data.trend) && data.trend.length >= 2 && data.trend.every(isRecord)) {
          const step = Math.max(1, Math.ceil(data.trend.length / MAX_VIEW_POINTS));
          const points = data.trend
            .filter((_, i) => i % step === 0)
            .map((p) => ({
              x: Array.isArray(p.keys) && typeof p.keys[0] === "string" ? p.keys[0] : "",
              y: typeof p.clicks === "number" && Number.isFinite(p.clicks) ? p.clicks : 0,
            }))
            .filter((p) => p.x.length > 0);
          if (points.length >= 2) {
            view.series = { metric: "clicks", points };
          }
        }
        if (Array.isArray(data.rows) && data.rows.length && data.rows.every(isRecord)) {
          const dimCol = args.mode === "overview" ? "key" : args.mode;
          const normalized = data.rows.map((r) => ({
            [dimCol]: Array.isArray(r.keys) && r.keys.length ? String(r.keys[0]) : "",
            clicks: r.clicks,
            impressions: r.impressions,
            ctr: r.ctr,
            position: r.position,
          }));
          const table = tableFromRows(normalized, [dimCol, "clicks", "impressions", "ctr", "position"]);
          if (table) view.table = table;
        }
        return view.table || view.series ? view : undefined;
      },
    });
  }

  const specs: AiToolSpec[] = [...tools.values()].map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: toJsonSchema(tool.inputSchema),
  }));

  function usesDuckDb(name: string, input?: unknown): boolean {
    const tool = tools.get(name);
    if (!tool) return true;
    if (typeof tool.usesDuckDb === "function") {
      const parsed = tool.inputSchema.safeParse(isRecord(input) ? input : {});
      return parsed.success ? tool.usesDuckDb(parsed.data) : false;
    }
    return tool.usesDuckDb;
  }

  async function run(name: string, input: unknown): Promise<AskToolOutcome> {
    const tool = tools.get(name);
    if (!tool) {
      return {
        text: `Unknown tool "${name.slice(0, 64)}". Available tools: ${[...tools.keys()].join(", ")}`,
        isError: true,
      };
    }
    const parsed = tool.inputSchema.safeParse(isRecord(input) ? input : {});
    if (!parsed.success) {
      return { text: zodMessage(parsed.error), isError: true };
    }
    let data: unknown;
    try {
      data = await tool.execute(parsed.data);
    } catch (error) {
      if (signal.aborted) throw error;
      return {
        text: error instanceof HttpError && error.status < 500 ? error.message : "Unable to read analytics",
        isError: true,
      };
    }

    let view: AskView | undefined;
    try {
      view = tool.toView ? tool.toView(parsed.data, data) : askView(parsed.data, data);
    } catch {
      view = undefined;
    }

    const rawText = JSON.stringify(data);
    if (Buffer.byteLength(rawText) > queryLimits.maxResponseBytes) {
      return { text: "Response exceeds the budget; narrow the date range, add filters, or lower limit.", isError: true };
    }
    const capped = capHeadTail(rawText, maxResultChars);
    return {
      text: capped.text,
      isError: false,
      truncated: capped.truncated,
      ...(view ? { view } : {}),
    };
  }

  return {
    specs,
    names: [...tools.keys()],
    usesDuckDb,
    run,
    seoConnected: seoReady,
  };
}

export type AskTools = ReturnType<typeof createAskTools>;
