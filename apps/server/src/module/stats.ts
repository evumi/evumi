import { parseJsonBody } from "../middleware/json-body";
import { Elysia } from "elysia";
import { authenticateApiKey, apiKeySite, siteGoals } from "@evumi/db";
import {
  HttpError,
  string,
  validStatsQuery,
  type StatsV1Endpoint,
} from "@evumi/shared";
import type { ServerServices } from "../services";
export function statsModule({ db, analytics }: ServerServices) {
  async function legacyStats(
    request: Request,
    endpoint: StatsV1Endpoint,
    set: { headers: Record<string, unknown> },
  ) {
    set.headers["cache-control"] = "no-store";
    set.headers["content-type"] = "application/json; charset=utf-8";
    const access = authenticateApiKey(db, request.headers.get("authorization"));
    set.headers["x-ratelimit-limit"] = "600";
    set.headers["x-ratelimit-remaining"] = String(access.remaining);
    set.headers["x-ratelimit-reset"] = String(Math.ceil(access.resetAt / 1000));
    const search = new URL(request.url).searchParams;
    if (new Set(search.keys()).size !== Array.from(search.keys()).length)
      throw new HttpError(400, "Repeated query parameters are not supported");
    const site = apiKeySite(
      db,
      access,
      string(search.get("site_id"), "site_id", 253),
    );
    return analytics("/stats/v1", {
      teamId: site.teamId,
      siteId: site.id,
      timezone: site.timezone,
      endpoint,
      params: Object.fromEntries(search),
      goals: siteGoals(db, site.id),
    });
  }

  return new Elysia({ name: "evumi-stats", aot: false })
    .onParse(parseJsonBody)
    .post("/v2/query", async ({ request, body, set }) => {
      set.headers["cache-control"] = "no-store";
      const access = authenticateApiKey(
        db,
        request.headers.get("authorization"),
      );
      set.headers["x-ratelimit-limit"] = "600";
      set.headers["x-ratelimit-remaining"] = String(access.remaining);
      set.headers["x-ratelimit-reset"] = String(
        Math.ceil(access.resetAt / 1000),
      );
      const query = validStatsQuery(body),
        site = apiKeySite(db, access, query.site_id);
      return analytics("/stats/query", {
        teamId: site.teamId,
        siteId: site.id,
        timezone: site.timezone,
        query,
        goals: siteGoals(db, site.id),
      });
    })
    .get("/v1/stats/realtime/visitors", ({ request, set }) =>
      legacyStats(request, "realtime", set),
    )
    .get("/v1/stats/aggregate", ({ request, set }) =>
      legacyStats(request, "aggregate", set),
    )
    .get("/v1/stats/breakdown", ({ request, set }) =>
      legacyStats(request, "breakdown", set),
    )
    .get("/v1/stats/timeseries", ({ request, set }) =>
      legacyStats(request, "timeseries", set),
    );
}
