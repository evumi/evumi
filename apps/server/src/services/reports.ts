import { authorizePublicReport, publicReportData } from "./public-reports";
import { grantSite, propertyKeys, segmentFilters, siteGoals, sitePreferences, type ControlDatabase } from "@evumi/db";
import {
  BOT_CATEGORIES, HttpError, expandSegmentFilters, object, string, validateReport, validDimension, validBreakdownOrder,
  validWebVitalsBreakdown, validErrorFingerprint, validErrorsOptions,
  type BotCategory, type ReportDimension, type Site, type WebVitalDimension,
} from "@evumi/shared";
import type { AnalyticsClient, AnalyticsTiming } from "./analytics";
import type { ReportPrincipal } from "./report-principal";

type DetailKind = "pages" | "events" | "sessions" | "realtime";

/** Grant principals have no saved reports of their own, so only user principals resolve a reader. */
function readerOf(principal: ReportPrincipal): string | null {
  if (principal.kind !== "user") throw new HttpError(404, "Site not found");
  return principal.userId;
}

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

  /** Bind one HTTP request's signal and optional timing collector, so a closed tab stops its query. */
  forRequest(signal: AbortSignal | undefined, onTiming?: (timing: AnalyticsTiming) => void): ReportService {
    if (!signal && !onTiming) return this;
    const analytics = this.analytics;
    return new ReportService(this.db, ((path, payload, options = {}) =>
      analytics(path, payload, {
        ...options,
        ...(signal ? { signal: options.signal ? AbortSignal.any([options.signal, signal]) : signal } : {}),
        ...(onTiming ? { onTiming } : {}),
      })) as AnalyticsClient);
  }

  private siteFor(principal: ReportPrincipal, siteId: string, allowPublic: boolean): Site {
    if (principal.kind === "grant") {
      const site = grantSite(this.db, principal, siteId);
      if (!site) throw new HttpError(404, "Site not found");
      return site;
    }
    const userId = readerOf(principal);
    return allowPublic ? this.db.reportSite(userId, siteId) : this.db.site(userId!, siteId);
  }

  /** Common authorization and filtering, without selecting or composing reports. */
  private prepare(principal: ReportPrincipal, siteId: string, input: Record<string, unknown>, allowPublic: boolean) {
    const site = this.siteFor(principal, siteId, allowPublic);
    // Saved segments expand here, after site authorization and before validation, so the
    // analytics process only ever receives ordinary filters and the combined count is checked.
    const filters = expandSegmentFilters(input.filters, id => {
      // Public readers and integration grants never see saved segments.
      if (principal.kind !== "user" || !principal.userId || site.publicAccess)
        throw new HttpError(404, "Segment not found or no longer available; remove it from the filters");
      return segmentFilters(this.db, principal.userId, site.id, id);
    });
    if (filters !== input.filters) input = { ...input, filters };
    const prefs = this.db.sqlite ? sitePreferences(this.db, site.id) : undefined;
    const scope = validateReport({
      ...input,
      goalDefinitions: undefined,
      reportingCurrency: prefs?.reportingCurrency,
      exchangeRates: prefs?.exchangeRates,
      teamId: site.teamId,
      siteId: site.id,
      timezone: site.timezone,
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

  overviewCard(principal: ReportPrincipal, siteId: string, body: unknown, allowPublic = false) {
    const { scope, read } = this.prepare(principal, siteId, { ...object(body), report: "overview" }, allowPublic);
    return read("/overview-card", scope);
  }

  /** Metric comparisons do not need a time series or all-time event bounds. */
  overviewMetrics(principal: ReportPrincipal, siteId: string, body: unknown, allowPublic = false) {
    const { scope, read } = this.prepare(principal, siteId, { ...object(body), report: "overview" }, allowPublic);
    return read("/overview-totals", scope);
  }

  /** "Current" is the server's clock; clients choose filters only, never the window. */
  currentVisitors(principal: ReportPrincipal, siteId: string, body: unknown, allowPublic = false, end = Date.now()) {
    const { scope, read } = this.prepare(principal, siteId, {
      filters: object(body).filters, report: "current-visitors", start: end - 300000, end, interval: "minute", includeImported: false,
    }, allowPublic);
    return read("/current-visitors", scope);
  }

  breakdown(principal: ReportPrincipal, siteId: string, body: unknown, dimension: ReportDimension, allowPublic = false) {
    dimension = validDimension(dimension);
    if (dimension === "goal") throw new HttpError(400, "Goals are filters, not a breakdown dimension");
    const input: Record<string, unknown> = { ...object(body), report: "breakdown", dimension };
    const { scope, read } = this.prepare(principal, siteId, input, allowPublic);
    return read("/breakdown", {
      ...scope, dimension, ...pageOptions(input, 9, dimension === "country" ? 250 : 100, 2000),
      ...validBreakdownOrder(dimension, input),
    });
  }

  propertyValues(principal: ReportPrincipal, siteId: string, body: unknown, allowPublic = false) {
    const input = object(body), property = input.property;
    // Property names are data: whitespace is significant and must not be normalized.
    if (typeof property !== "string" || !property.length || property.length > 200)
      throw new HttpError(400, "Invalid property");
    return this.breakdown(principal, siteId, input, `prop:${property}`, allowPublic);
  }

  goals(principal: ReportPrincipal, siteId: string, body: unknown, allowPublic = false) {
    const { site, scope, read } = this.prepare(principal, siteId, { ...object(body), report: "goals" }, allowPublic);
    return read("/goals", { ...scope, goals: siteGoals(this.db, site.id) });
  }

  async properties(principal: ReportPrincipal, siteId: string, body: unknown, allowPublic = false) {
    const input = { ...object(body), report: "properties" };
    const { site, scope } = this.prepare(principal, siteId, input, allowPublic);
    const keys = await this.analytics("/properties", scope) as string[];
    return publicReportData(this.db, site, propertyKeys(this.db, site.id, keys), input);
  }

  details(principal: ReportPrincipal, siteId: string, body: unknown, kind: DetailKind, allowPublic = false) {
    if (!["pages", "events", "sessions", "realtime"].includes(kind)) throw new HttpError(400, "Invalid detail query");
    const raw = object(body), options: Record<string, unknown> = { ...object(raw.options ?? {}), kind };
    for (const key of ["search", "limit", "offset", "sort", "direction"])
      if (raw[key] !== undefined) options[key] = raw[key];
    const { scope, read } = this.prepare(principal, siteId, { ...raw, report: "details", options }, allowPublic);
    const sort = options.sort ?? (kind === "sessions" || kind === "realtime" ? "startedAt" : kind === "pages" ? "pageviews" : "events");
    const allowedSort = kind === "sessions" || kind === "realtime" ? ["startedAt", "duration", "events", "pageviews"] : ["name", "visitors", "visits", "events", "pageviews", "bounceRate", "duration"];
    const direction = options.direction ?? "desc";
    if (!allowedSort.includes(sort as string) || !["asc", "desc"].includes(direction as string)) throw new HttpError(400, "Invalid detail sort");
    return read("/details", {
      ...scope, options: { kind, ...pageOptions(options, 25, 100, 500), sort, direction },
    });
  }

  sessionTimeline(principal: ReportPrincipal, siteId: string, body: unknown, allowPublic = false) {
    const input: Record<string, unknown> = { ...object(body), report: "session-timeline" };
    const { scope, read } = this.prepare(principal, siteId, input, allowPublic);
    return read("/session-timeline", { ...scope, sessionId: string(input.sessionId, "sessionId", 200) });
  }

  funnel(principal: ReportPrincipal, siteId: string, body: unknown, allowPublic = false) {
    const input: Record<string, unknown> = { ...object(body), report: "funnel" };
    const { site, scope, read } = this.prepare(principal, siteId, input, allowPublic);
    const saved = site.publicAccess ? this.db.funnels(readerOf(principal), siteId, true).find(f => f.id === input.funnelId) : undefined;
    if (site.publicAccess && !saved) throw new HttpError(404, "Public funnel not found");
    return read("/funnel", { ...scope, definition: saved?.definition ?? input.definition });
  }

  explore(principal: ReportPrincipal, siteId: string, body: unknown, allowPublic = false) {
    const input: Record<string, unknown> = { ...object(body), report: "explore" };
    const { scope, read } = this.prepare(principal, siteId, input, allowPublic);
    return read("/explore", { ...scope, journey: input.journey });
  }

  /** p75, distribution and samples for the five metrics; a p75 trend when the body names an interval. */
  webVitals(principal: ReportPrincipal, siteId: string, body: unknown, allowPublic = false) {
    const { scope, read } = this.prepare(principal, siteId, { ...object(body), report: "web-vitals" }, allowPublic);
    return read("/web-vitals", scope);
  }

  /** One metric ranked by the dimension its route or tool fixes; the body cannot choose another. */
  webVitalsBreakdown(principal: ReportPrincipal, siteId: string, body: unknown, dimension: WebVitalDimension, allowPublic = false) {
    const input: Record<string, unknown> = { ...object(body), dimension, interval: undefined, report: "web-vitals-breakdown" };
    const options = validWebVitalsBreakdown(input);
    const { scope, read } = this.prepare(principal, siteId, input, allowPublic);
    return read("/web-vitals/breakdown", { ...scope, options });
  }

  /**
   * JavaScript error issues grouped by fingerprint. Never public: error messages and stacks can
   * name internal pages and code, so a public share page cannot read it, whatever its settings.
   */
  errors(principal: ReportPrincipal, siteId: string, body: unknown) {
    const input: Record<string, unknown> = { ...object(body), interval: undefined, report: "errors" };
    const options = validErrorsOptions(input);
    const { scope, read } = this.prepare(principal, siteId, input, false);
    return read("/errors", { ...scope, options });
  }

  /** One error issue by fingerprint: frames, breakdowns and recent occurrences. */
  errorIssue(principal: ReportPrincipal, siteId: string, body: unknown) {
    const input: Record<string, unknown> = { ...object(body), interval: undefined, report: "error-issue" };
    const fingerprint = validErrorFingerprint(input.fingerprint);
    const { scope, read } = this.prepare(principal, siteId, input, false);
    return read("/errors/issue", { ...scope, fingerprint });
  }

  bots(principal: ReportPrincipal, siteId: string, body: unknown, allowPublic = false) {
    const input: Record<string, unknown> = { ...object(body), report: "bots" };
    const { scope, read } = this.prepare(principal, siteId, input, allowPublic);
    if (scope.filters?.length) throw new HttpError(400, "Bot reports use their own search filter");
    let category: BotCategory | undefined;
    if (input.category !== undefined) {
      if (
        typeof input.category !== "string" ||
        !(BOT_CATEGORIES as readonly string[]).includes(input.category)
      ) {
        throw new HttpError(400, "Invalid bot category");
      }
      category = input.category as BotCategory;
    }
    return read("/bots", {
      ...scope,
      ...pageOptions(input, 25, 100, 200),
      ...(category !== undefined ? { category } : {}),
    });
  }

  /** AI crawler requests recorded from the site's server-side request log (POST /api/v1/crawls). */
  crawls(principal: ReportPrincipal, siteId: string, body: unknown, allowPublic = false) {
    const { scope, read } = this.prepare(principal, siteId, { ...object(body), report: "bot-crawls" }, allowPublic);
    if (scope.filters?.length) throw new HttpError(400, "Crawler reports have no filters");
    return read("/bots/crawls", scope);
  }

  /** Compatibility adapter. Dashboard and MCP callers use the named methods above. */
  query(principal: ReportPrincipal, siteId: string, body: unknown, allowPublic = false) {
    const input = object(body);
    switch (input.report ?? "breakdown") {
      case "overview": {
        const { scope, read } = this.prepare(principal, siteId, { ...input, report: "overview" }, allowPublic);
        return read("/overview", scope);
      }
      case "breakdown": return this.breakdown(principal, siteId, input, validDimension(input.dimension), allowPublic);
      case "goals": return this.goals(principal, siteId, input, allowPublic);
      case "properties": return this.properties(principal, siteId, input, allowPublic);
      case "details": return this.details(principal, siteId, input, object(input.options).kind as DetailKind, allowPublic);
      case "session-timeline": return this.sessionTimeline(principal, siteId, input, allowPublic);
      case "funnel": return this.funnel(principal, siteId, input, allowPublic);
      case "explore": return this.explore(principal, siteId, input, allowPublic);
      case "bots": return this.bots(principal, siteId, input, allowPublic);
      default: throw new HttpError(400, "Invalid report");
    }
  }

  overview(principal: ReportPrincipal, siteId: string, query: Record<string, string | undefined>, allowPublic = false) {
    const end = Number(query.end || Date.now()), start = Number(query.start || end - 30 * 86400000);
    return this.query(principal, siteId, {
      report: "overview", start, end,
      includeImported: query.includeImported === undefined ? undefined : query.includeImported === "true" ? true : query.includeImported === "false" ? false : query.includeImported,
    }, allowPublic);
  }

  async summary(principal: ReportPrincipal, siteId: string, allowPublic = false) {
    const site = this.siteFor(principal, siteId, allowPublic), end = Date.now();
    const result = await this.analytics("/summary", {
      teamId: site.teamId, siteId: site.id, timezone: site.timezone, start: end - 86400000, end,
    }) as Record<string, unknown>;
    return site.publicAccess && !site.publicSettings!.sections.realtime ? { ...result, currentVisitors: null } : result;
  }
}
