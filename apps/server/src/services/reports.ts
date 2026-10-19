import { propertyKeys, siteGoals, type ControlDatabase } from "@evumi/db";
import {
  HttpError,
  object,
  validateReport,
  validDimension,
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
    if (input.report === "bots") return analytics("/bots", {...scope, search: input.search ?? "", offset: input.offset ?? 0, limit: input.limit ?? 25});
    if (input.report === "details")
      return analytics("/details", {
        ...scope,
        options: object(input.options),
      });
    if (input.report === "session-timeline")
      return analytics("/session-timeline", {
        ...scope,
        sessionId: input.sessionId,
      });
    if (input.report === "overview") return analytics("/overview", scope);
    if (input.report === "goals")
      return analytics("/goals", { ...scope, goals: siteGoals(db, site.id) });
    if (input.report === "funnel")
      return analytics("/funnel", { ...scope, definition: input.definition });
    if (input.report === "explore")
      return analytics("/explore", { ...scope, journey: input.journey });
    if (input.report === "properties") {
      const keys = (await analytics("/properties", scope)) as string[];
      return propertyKeys(db, site.id, keys);
    }
    return analytics("/breakdown", {
      ...scope,
      dimension: validDimension(input.dimension),
      limit: input.limit ?? 9,
      search: input.search ?? "",
      offset: input.offset ?? 0,
    });
  }
  overview(
    userId: string | null,
    siteId: string,
    query: Record<string, string | undefined>,
    allowPublic = false,
  ) {
    const site = allowPublic ? this.db.reportSite(userId, siteId) : this.db.site(userId!, siteId);
    const end = Number(query.end || Date.now()),
      start = Number(query.start || end - 30 * 86400000);
    return this.analytics(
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
    );
  }
  summary(userId: string | null, siteId: string, allowPublic = false) {
    const site = allowPublic ? this.db.reportSite(userId, siteId) : this.db.site(userId!, siteId),
      end = Date.now();
    return this.analytics("/summary", {
      teamId: site.teamId,
      siteId: site.id,
      timezone: site.timezone,
      start: end - 86400000,
      end,
    });
  }
}
