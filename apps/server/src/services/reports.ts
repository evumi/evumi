import { authorizePublicReport, publicReportData } from "./public-reports";
import { propertyKeys, siteGoals, type ControlDatabase } from "@evumi/db";
import {
  HttpError, object, string, validateReport, validDimension, validBreakdownOrder,
  type ReportDimension,
} from "@evumi/shared";
import type { AnalyticsClient } from "./analytics";

type DetailKind = "pages" | "events" | "sessions" | "realtime";

/** Reject unbounded work before forwarding to the analytics process. */
function pageOptions(input: Record<string, unknown>, defaultLimit: number, maxLimit: number, maxSearch: number) {
  const limit = input.limit ?? defaultLimit, offset = input.offset ?? 0, search = input.search ?? "";
  if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > maxLimit ||
      !Number.isSafeInteger(offset) || (offset as number) < 0 || (offset as number) > 100000 ||
      typeof search !== "string" || search.length > maxSearch)
    throw new HttpError(400, "Invalid report search, offset or limit");
  return { limit: limit as number, offset: offset as number, search };
}

export class ReportService {
  constructor(private db: ControlDatabase, private analytics: AnalyticsClient) {}

  /** Bind one HTTP request's signal, so a closed tab or superseded card stops its analytics query. */
  forRequest(signal: AbortSignal | undefined): ReportService {
    if (!signal) return this;
    const analytics = this.analytics;
    return new ReportService(this.db, ((path, payload, options = {}) =>
      analytics(path, payload, { ...options, signal: options.signal ? AbortSignal.any([options.signal, signal]) : signal })) as AnalyticsClient);
  }

  /** Common authorization and filtering, without selecting or composing reports. */
  private prepare(userId: string | null, siteId: string, input: Record<string, unknown>, allowPublic: boolean) {
    const site = allowPublic ? this.db.reportSite(userId, siteId) : this.db.site(userId!, siteId);
    const scope = validateReport({
      ...input, goalDefinitions: undefined, teamId: site.teamId, siteId: site.id, timezone: site.timezone,
    });
    authorizePublicReport(site, input, scope.filters);
    if (scope.filters?.some(f => f.dimension === "goal")) {
      scope.goalDefinitions = siteGoals(this.db, site.id);
      if (scope.filters.some(f => f.dimension === "goal" &&
          f.values.some(id => !scope.goalDefinitions!.some(g => g.id === id))))
        throw new HttpError(404, "目标已删除或不属于当前站点，请移除该筛选");
    }
    const read = async (path: string, body: unknown) =>
      publicReportData(this.db, site, await this.analytics(path, body), input);
    return { site, scope, read };
  }

  overviewCard(userId: string | null, siteId: string, body: unknown, allowPublic = false) {
    const { scope, read } = this.prepare(userId, siteId, { ...object(body), report: "overview" }, allowPublic);
    return read("/overview-card", scope);
  }

  /** Metric comparisons do not need a time series or all-time event bounds. */
  overviewMetrics(userId: string | null, siteId: string, body: unknown, allowPublic = false) {
    const { scope, read } = this.prepare(userId, siteId, { ...object(body), report: "overview" }, allowPublic);
    return read("/overview-totals", scope);
  }

  /** "Current" is the server's clock; clients choose filters only, never the window. */
  currentVisitors(userId: string | null, siteId: string, body: unknown, allowPublic = false, end = Date.now()) {
    const { scope, read } = this.prepare(userId, siteId, {
      filters: object(body).filters, report: "current-visitors", start: end - 300000, end, interval: "minute", includeImported: false,
    }, allowPublic);
    return read("/current-visitors", scope);
  }

  breakdown(userId: string | null, siteId: string, body: unknown, dimension: ReportDimension, allowPublic = false) {
    dimension = validDimension(dimension);
    if (dimension === "goal") throw new HttpError(400, "Goals are filters, not a breakdown dimension");
    const input: Record<string, unknown> = { ...object(body), report: "breakdown", dimension };
    const { scope, read } = this.prepare(userId, siteId, input, allowPublic);
    return read("/breakdown", {
      ...scope, dimension, ...pageOptions(input, 9, dimension === "country" ? 250 : 100, 2000),
      ...validBreakdownOrder(dimension, input),
    });
  }

  propertyValues(userId: string | null, siteId: string, body: unknown, allowPublic = false) {
    const input = object(body), property = input.property;
    // Property names are data: whitespace is significant and must not be normalized.
    if (typeof property !== "string" || !property.length || property.length > 200)
      throw new HttpError(400, "Invalid property");
    return this.breakdown(userId, siteId, input, `prop:${property}`, allowPublic);
  }

  goals(userId: string | null, siteId: string, body: unknown, allowPublic = false) {
    const { site, scope, read } = this.prepare(userId, siteId, { ...object(body), report: "goals" }, allowPublic);
    return read("/goals", { ...scope, goals: siteGoals(this.db, site.id) });
  }

  async properties(userId: string | null, siteId: string, body: unknown, allowPublic = false) {
    const input = { ...object(body), report: "properties" };
    const { site, scope } = this.prepare(userId, siteId, input, allowPublic);
    const keys = await this.analytics("/properties", scope) as string[];
    return publicReportData(this.db, site, propertyKeys(this.db, site.id, keys), input);
  }

  details(userId: string | null, siteId: string, body: unknown, kind: DetailKind, allowPublic = false) {
    if (!["pages", "events", "sessions", "realtime"].includes(kind)) throw new HttpError(400, "Invalid detail query");
    const raw = object(body), options: Record<string, unknown> = { ...object(raw.options ?? {}), kind };
    for (const key of ["search", "limit", "offset", "sort", "direction"])
      if (raw[key] !== undefined) options[key] = raw[key];
    const { scope, read } = this.prepare(userId, siteId, { ...raw, report: "details", options }, allowPublic);
    const sort = options.sort ?? (kind === "sessions" || kind === "realtime" ? "startedAt" : kind === "pages" ? "pageviews" : "events");
    const allowedSort = kind === "sessions" || kind === "realtime" ? ["startedAt", "duration", "events", "pageviews"] : ["name", "visitors", "visits", "events", "pageviews", "bounceRate", "duration"];
    const direction = options.direction ?? "desc";
    if (!allowedSort.includes(sort as string) || !["asc", "desc"].includes(direction as string)) throw new HttpError(400, "Invalid detail sort");
    return read("/details", {
      ...scope, options: { kind, ...pageOptions(options, 25, 100, 500), sort, direction },
    });
  }

  sessionTimeline(userId: string | null, siteId: string, body: unknown, allowPublic = false) {
    const input: Record<string, unknown> = { ...object(body), report: "session-timeline" };
    const { scope, read } = this.prepare(userId, siteId, input, allowPublic);
    return read("/session-timeline", { ...scope, sessionId: string(input.sessionId, "sessionId", 200) });
  }

  funnel(userId: string | null, siteId: string, body: unknown, allowPublic = false) {
    const input: Record<string, unknown> = { ...object(body), report: "funnel" };
    const { site, scope, read } = this.prepare(userId, siteId, input, allowPublic);
    const saved = site.publicAccess ? this.db.funnels(userId, siteId, true).find(f => f.id === input.funnelId) : undefined;
    if (site.publicAccess && !saved) throw new HttpError(404, "Public funnel not found");
    return read("/funnel", { ...scope, definition: saved?.definition ?? input.definition });
  }

  explore(userId: string | null, siteId: string, body: unknown, allowPublic = false) {
    const input: Record<string, unknown> = { ...object(body), report: "explore" };
    const { scope, read } = this.prepare(userId, siteId, input, allowPublic);
    return read("/explore", { ...scope, journey: input.journey });
  }

  bots(userId: string | null, siteId: string, body: unknown, allowPublic = false) {
    const input = { ...object(body), report: "bots" };
    const { scope, read } = this.prepare(userId, siteId, input, allowPublic);
    if (scope.filters?.length) throw new HttpError(400, "Bot reports use their own search filter");
    return read("/bots", { ...scope, ...pageOptions(input, 25, 100, 200) });
  }

  /** Compatibility adapter. Dashboard and MCP callers use the named methods above. */
  query(userId: string | null, siteId: string, body: unknown, allowPublic = false) {
    const input = object(body);
    switch (input.report ?? "breakdown") {
      case "overview": {
        const { scope, read } = this.prepare(userId, siteId, { ...input, report: "overview" }, allowPublic);
        return read("/overview", scope);
      }
      case "breakdown": return this.breakdown(userId, siteId, input, validDimension(input.dimension), allowPublic);
      case "goals": return this.goals(userId, siteId, input, allowPublic);
      case "properties": return this.properties(userId, siteId, input, allowPublic);
      case "details": return this.details(userId, siteId, input, object(input.options).kind as DetailKind, allowPublic);
      case "session-timeline": return this.sessionTimeline(userId, siteId, input, allowPublic);
      case "funnel": return this.funnel(userId, siteId, input, allowPublic);
      case "explore": return this.explore(userId, siteId, input, allowPublic);
      case "bots": return this.bots(userId, siteId, input, allowPublic);
      default: throw new HttpError(400, "Invalid report");
    }
  }

  overview(userId: string | null, siteId: string, query: Record<string, string | undefined>, allowPublic = false) {
    const end = Number(query.end || Date.now()), start = Number(query.start || end - 30 * 86400000);
    return this.query(userId, siteId, {
      report: "overview", start, end,
      includeImported: query.includeImported === undefined ? undefined : query.includeImported === "true" ? true : query.includeImported === "false" ? false : query.includeImported,
    }, allowPublic);
  }

  async summary(userId: string | null, siteId: string, allowPublic = false) {
    const site = allowPublic ? this.db.reportSite(userId, siteId) : this.db.site(userId!, siteId), end = Date.now();
    const result = await this.analytics("/summary", {
      teamId: site.teamId, siteId: site.id, timezone: site.timezone, start: end - 86400000, end,
    }) as Record<string, unknown>;
    return site.publicAccess && !site.publicSettings!.sections.realtime ? { ...result, currentVisitors: null } : result;
  }
}
