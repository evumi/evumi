import { authorizePublicReport, publicReportData } from "./public-reports";
import { propertyKeys, siteGoals, type ControlDatabase } from "@evumi/db";
import {
  HttpError,
  object,
  validateReport,
  validDimension,
  validBreakdownOrder,
} from "@evumi/shared";
import type { AnalyticsClient } from "./analytics";
export class ReportService {
  constructor(
    private db: ControlDatabase,
    private analytics: AnalyticsClient,
  ) {}
  async query(userId: string | null, siteId: string, body: unknown, allowPublic = false) {
    const { db, analytics } = this;
    const site = allowPublic ? db.reportSite(userId, siteId) : db.site(userId!, siteId),
      input = object(body);
    const scope = validateReport({
      ...input,
      goalDefinitions: undefined,
      teamId: site.teamId,
      siteId: site.id,
      timezone: site.timezone,
    });
    authorizePublicReport(site, input, scope.filters);
    const read = async (path: string, body: unknown) => publicReportData(db, site, await analytics(path, body), input);
    if (scope.filters?.some((f) => f.dimension === "goal")) {
      scope.goalDefinitions = siteGoals(db, site.id);
      if (
        scope.filters.some(
          (f) =>
            f.dimension === "goal" &&
            f.values.some(
              (id) => !scope.goalDefinitions!.some((g) => g.id === id),
            ),
        )
      )
        throw new HttpError(404, "目标已删除或不属于当前站点，请移除该筛选");
    }
    if (input.report === "bots") return read("/bots", {...scope, search: input.search ?? "", offset: input.offset ?? 0, limit: input.limit ?? 25});
    if (input.report === "details")
      return read("/details", {
        ...scope,
        options: object(input.options),
      });
    if (input.report === "session-timeline")
      return read("/session-timeline", {
        ...scope,
        sessionId: input.sessionId,
      });
    if (input.report === "overview") return read("/overview", scope);
    if (input.report === "goals")
      return read("/goals", { ...scope, goals: siteGoals(db, site.id) });
    if (input.report === "funnel") {
      const saved = site.publicAccess ? db.funnels(userId, siteId, true).find(f => f.id === input.funnelId) : undefined;
      if (site.publicAccess && !saved) throw new HttpError(404, "Public funnel not found");
      return read("/funnel", { ...scope, definition: saved?.definition ?? input.definition });
    }
    if (input.report === "explore")
      return read("/explore", { ...scope, journey: input.journey });
    if (input.report === "properties") {
      const keys = (await analytics("/properties", scope)) as string[];
      return publicReportData(db, site, propertyKeys(db, site.id, keys), input);
    }
    return read("/breakdown", {
      ...scope,
      dimension: validDimension(input.dimension),
      limit: input.limit ?? 9,
      search: input.search ?? "",
      offset: input.offset ?? 0,
      ...validBreakdownOrder(validDimension(input.dimension), input),
    });
  }
  async overview(
    userId: string | null,
    siteId: string,
    query: Record<string, string | undefined>,
    allowPublic = false,
  ) {
    const site = allowPublic ? this.db.reportSite(userId, siteId) : this.db.site(userId!, siteId);
    const end = Number(query.end || Date.now()),
      start = Number(query.start || end - 30 * 86400000);
    return publicReportData(this.db, site, await this.analytics(
      "/overview",
      validateReport({
        teamId: site.teamId,
        siteId: site.id,
        timezone: site.timezone,
        start,
        end,
        includeImported:
          query.includeImported === undefined
            ? undefined
            : query.includeImported === "true"
              ? true
              : query.includeImported === "false"
                ? false
                : query.includeImported,
      }),
    ), {report: "overview"});
  }
  async summary(userId: string | null, siteId: string, allowPublic = false) {
    const site = allowPublic ? this.db.reportSite(userId, siteId) : this.db.site(userId!, siteId),
      end = Date.now();
    const result = await this.analytics("/summary", {
      teamId: site.teamId,
      siteId: site.id,
      timezone: site.timezone,
      start: end - 86400000,
      end,
    }) as Record<string, unknown>;
    return site.publicAccess && !site.publicSettings!.sections.realtime ? {...result,currentVisitors:null} : result;
  }
}
