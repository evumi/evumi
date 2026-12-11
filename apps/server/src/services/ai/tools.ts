import { HttpError, shiftStatsDate, statsDate, statsDayStart, type Site } from "@evumi/shared";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ServerServices } from "../index";
import { analyticsResult, registerAnalyticsTools } from "../mcp-analytics-tools";
import type { AiToolSpec } from "./provider";

/**
 * Tools that never reach the assistant: they enumerate beyond the one site being asked about
 * (sites, team boards) or return per-visit records rather than aggregated reports.
 */
export const askExcludedTools = new Set([
  "list_sites", "list_boards", "get_board",
  "query_sessions_details", "query_session_timeline", "query_realtime_activity",
]);

export type AskView = {
  table?: { columns: string[]; rows: (string | number | null)[][]; total: number };
  series?: { metric: string; points: { x: string; y: number }[] };
};
export type AskToolOutcome = { text: string; isError: boolean; view?: AskView };

type Registered = { schema: z.ZodObject<any>; handler: (args: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> };
const isSchema = (value: unknown): value is z.ZodType => !!value && typeof value === "object" && "_zod" in (value as object);

const MAX_VIEW_ROWS = 10, MAX_VIEW_COLUMNS = 6, MAX_VIEW_POINTS = 120, MAX_CELL = 80;
const preferredSeriesMetrics = ["visitors", "pageviews", "visits", "events", "count"];

function cell(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") return value.length > MAX_CELL ? value.slice(0, MAX_CELL - 1) + "…" : value;
  if (typeof value === "boolean") return String(value);
  return null;
}
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** A compact table and trend for the panel, read from a tool's JSON result. Nothing here reaches the model. */
export function askView(args: unknown, data: unknown): AskView | undefined {
  if (!isRecord(data)) return undefined;
  const view: AskView = {};
  const series = data.series;
  if (Array.isArray(series) && series.length > 1 && series.every(isRecord)) {
    const first = series[0] as Record<string, unknown>;
    const key = preferredSeriesMetrics.find(k => typeof first[k] === "number") ?? Object.keys(first).find(k => k !== "date" && typeof first[k] === "number");
    const label = ["date", "time", "hour", "x"].find(k => typeof first[k] === "string");
    if (key && label) {
      const step = Math.max(1, Math.ceil(series.length / MAX_VIEW_POINTS));
      view.series = { metric: key, points: series.filter((_, i) => i % step === 0).map(p => ({ x: String(p[label]), y: typeof p[key] === "number" ? (p[key] as number) : 0 })) };
    }
  }
  const results = data.results;
  if (Array.isArray(results) && results.length && results.every(r => isRecord(r) && Array.isArray(r.dimensions) && Array.isArray(r.metrics))) {
    const query = (isRecord(data.query) ? data.query : isRecord(args) ? args : {}) as Record<string, unknown>;
    const dimensions = Array.isArray(query.dimensions) ? query.dimensions.map(String) : [], metrics = Array.isArray(query.metrics) ? query.metrics.map(String) : [];
    const rows = results as { dimensions: unknown[]; metrics: unknown[] }[];
    const width = rows[0]!.dimensions.length + rows[0]!.metrics.length;
    const columns = Array.from({ length: Math.min(width, MAX_VIEW_COLUMNS) }, (_, i) => i < rows[0]!.dimensions.length ? dimensions[i] ?? `dimension ${i + 1}` : metrics[i - rows[0]!.dimensions.length] ?? `metric ${i + 1}`);
    view.table = { columns, total: rows.length, rows: rows.slice(0, MAX_VIEW_ROWS).map(r => [...r.dimensions, ...r.metrics].slice(0, MAX_VIEW_COLUMNS).map(cell)) };
    // A time series from Stats: dimension 0 is the time bucket.
    if (!view.series && dimensions[0]?.startsWith("time") && rows.length > 1 && typeof rows[0]!.metrics[0] === "number")
      view.series = { metric: metrics[0] ?? "value", points: rows.slice(0, MAX_VIEW_POINTS * 2).map(r => ({ x: String(r.dimensions[0]), y: typeof r.metrics[0] === "number" ? r.metrics[0] : 0 })) };
  } else {
    const list = Object.entries(data).find(([k, v]) => k !== "series" && Array.isArray(v) && v.length && v.every(isRecord));
    if (list) {
      const rows = list[1] as Record<string, unknown>[];
      const columns = Object.keys(rows[0]!).filter(k => ["string", "number", "boolean"].includes(typeof rows[0]![k]) || rows[0]![k] === null).slice(0, MAX_VIEW_COLUMNS);
      if (columns.length) view.table = { columns, total: rows.length, rows: rows.slice(0, MAX_VIEW_ROWS).map(r => columns.map(c => cell(r[c]))) };
    }
  }
  return view.table || view.series ? view : undefined;
}

function zodMessage(error: z.ZodError) {
  return "Invalid arguments: " + error.issues.slice(0, 4).map(i => `${i.path.join(".") || "input"}: ${i.message}`).join("; ").slice(0, 400);
}

/**
 * The assistant's tool set for ONE site: the MCP analytics tools, registered through the same
 * code, run in-process under the asking member. The site id is not a model argument: it is
 * fixed here, and the authorization callbacks refuse any other site.
 */
export function createAskTools(options: { services: ServerServices; userId: string; site: Site; signal: AbortSignal; maxResultChars: number }) {
  const { services, userId, site, signal, maxResultChars } = options;
  const registered = new Map<string, Registered & { description: string }>();
  const sink = {
    registerTool(name: string, config: { description?: string; inputSchema?: unknown }, handler: Registered["handler"]) {
      if (askExcludedTools.has(name)) return {};
      const schema = isSchema(config.inputSchema) ? config.inputSchema as z.ZodObject<any> : z.object((config.inputSchema ?? {}) as z.ZodRawShape);
      registered.set(name, { schema, handler, description: config.description ?? name });
      return {};
    },
  } as unknown as McpServer;
  registerAnalyticsTools(sink, {
    services, userId, permitted: [site.id], signal, result: analyticsResult,
    requireSite: (id) => {
      if (id !== site.id) throw new HttpError(403, "Only the current site can be queried");
      return services.db.site(userId, id);
    },
  });

  const toSpec = (name: string, entry: Registered & { description: string }): AiToolSpec => {
    const json = z.toJSONSchema(entry.schema, { io: "input", unrepresentable: "any" }) as Record<string, any>;
    delete json.$schema;
    if (json.properties) delete json.properties.siteId;
    if (Array.isArray(json.required)) { json.required = json.required.filter((k: string) => k !== "siteId"); if (!json.required.length) delete json.required; }
    return { name, description: entry.description, inputSchema: { type: "object", ...json } };
  };
  const specs: AiToolSpec[] = [...registered].map(([name, entry]) => toSpec(name, entry));
  specs.push({
    name: "resolve_dates",
    description: `Convert calendar dates in the site's reporting timezone (${site.timezone}) into the UTC epoch milliseconds the report tools take as start and end. "to" is inclusive; the returned end is exclusive. Use it for every date range; never compute epoch values yourself.`,
    inputSchema: { type: "object", properties: { from: { type: "string", description: "First day, YYYY-MM-DD." }, to: { type: "string", description: "Last day (inclusive), YYYY-MM-DD." } }, required: ["from", "to"] },
  });

  function resolveDates(input: unknown) {
    const parsed = z.object({ from: z.string(), to: z.string() }).safeParse(input);
    if (!parsed.success) throw new HttpError(400, zodMessage(parsed.error));
    const { from, to } = parsed.data;
    const start = statsDayStart(from, site.timezone), end = statsDayStart(shiftStatsDate(to, 1), site.timezone);
    const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
    if (end <= start) throw new HttpError(400, "to must not be before from");
    if (days > 366) throw new HttpError(400, "At most 366 days");
    return { timezone: site.timezone, from, to, start, end, days, today: statsDate(Date.now(), site.timezone) };
  }

  function truncate(text: string) {
    if (text.length <= maxResultChars) return text;
    return text.slice(0, maxResultChars) + `\n[truncated: showing ${maxResultChars} of ${text.length} characters. Narrow the date range, add filters, or lower limit.]`;
  }

  async function run(name: string, input: unknown): Promise<AskToolOutcome> {
    let text: string, isError: boolean;
    try {
      if (name === "resolve_dates") {
        text = JSON.stringify(resolveDates(input)); isError = false;
      } else {
        const entry = registered.get(name);
        if (!entry) return { text: `Unknown tool ${name.slice(0, 64)}`, isError: true };
        const parsed = entry.schema.safeParse({ ...(isRecord(input) ? input : {}), siteId: site.id });
        if (!parsed.success) return { text: zodMessage(parsed.error), isError: true };
        const out = await entry.handler(parsed.data);
        text = out.content.map(c => c.text).join("\n"); isError = !!out.isError;
      }
    } catch (error) {
      if (signal.aborted) throw error;
      return { text: error instanceof HttpError && error.status < 500 ? error.message : "Unable to read analytics", isError: true };
    }
    let view: AskView | undefined;
    if (!isError) {
      try { view = askView(input, JSON.parse(text)); } catch { /* not JSON: no view */ }
    }
    return { text: truncate(text), isError, ...(view ? { view } : {}) };
  }

  return { specs, run, names: specs.map(s => s.name) };
}
export type AskTools = ReturnType<typeof createAskTools>;
