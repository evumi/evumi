import { parseJsonBody } from "../middleware/json-body";
import { Elysia } from "elysia";
import { breakdownCardPaths } from "@evumi/shared";
import { authPlugin } from "../plugins/auth";
import { ReportService } from "../services/reports";
import type { ServerServices } from "../services";
export function reportsModule({ auth, db, analytics }: ServerServices) {
  const reports = new ReportService(db, analytics);
  const app = new Elysia({ name: "evumi-reports", prefix: "/sites/:id", aot: false })
    .use(authPlugin(auth))
    .guard({ optionalAuth: true })
    .onParse(parseJsonBody)
    .post("/report", ({ readerId, params, body }) =>
      reports.query(readerId, params.id, body, true),
    )
    .get("/overview", ({ readerId, params, query }) =>
      reports.overview(readerId, params.id, query, true),
    )
    .get("/summary", ({ readerId, params, set }) => { set.headers["cache-control"] = "private, no-store"; return reports.summary(readerId, params.id, true); })
    .post("/reports/overview", ({ readerId, params, body }) => reports.overviewCard(readerId, params.id, body, true))
    .post("/reports/metrics", ({ readerId, params, body }) => reports.overviewMetrics(readerId, params.id, body, true))
    .post("/reports/current-visitors", ({ readerId, params, body }) => reports.currentVisitors(readerId, params.id, body, true))
    .post("/reports/goals", ({ readerId, params, body }) => reports.goals(readerId, params.id, body, true))
    .post("/reports/properties", ({ readerId, params, body }) => reports.properties(readerId, params.id, body, true))
    .post("/reports/property-values", ({ readerId, params, body }) => reports.propertyValues(readerId, params.id, body, true))
    .post("/reports/funnel", ({ readerId, params, body }) => reports.funnel(readerId, params.id, body, true))
    .post("/reports/explore", ({ readerId, params, body }) => reports.explore(readerId, params.id, body, true))
    .post("/reports/bots", ({ readerId, params, body }) => reports.bots(readerId, params.id, body, true))
    .post("/reports/pages/details", ({ readerId, params, body }) => reports.details(readerId, params.id, body, "pages", true))
    .post("/reports/events/details", ({ readerId, params, body }) => reports.details(readerId, params.id, body, "events", true))
    .post("/reports/sessions/details", ({ readerId, params, body }) => reports.details(readerId, params.id, body, "sessions", true))
    .post("/reports/realtime/activity", ({ readerId, params, body }) => reports.details(readerId, params.id, body, "realtime", true))
    .post("/reports/sessions/timeline", ({ readerId, params, body }) => reports.sessionTimeline(readerId, params.id, body, true));
  // Register fixed resources, never a client-selected report or dimension route.
  for (const dimension of Object.keys(breakdownCardPaths) as (keyof typeof breakdownCardPaths)[]) {
    app.post(breakdownCardPaths[dimension], ({ readerId, params, body }) =>
      reports.breakdown(readerId, params.id, body, dimension, true));
  }
  return app;
}
