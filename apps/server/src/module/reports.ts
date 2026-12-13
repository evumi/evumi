import { parseJsonBody } from "../middleware/json-body";
import { Elysia } from "elysia";
import { breakdownCardPaths, webVitalCardPaths } from "@evumi/shared";
import { authPlugin } from "../plugins/auth";
import { attachServerTiming } from "../services/analytics";
import { ReportService } from "../services/reports";
import { userPrincipal } from "../services/report-principal";
import type { ServerServices } from "../services";
export function reportsModule({ auth, db, analytics }: ServerServices) {
  const reports = new ReportService(db, analytics);
  const app = new Elysia({ name: "evumi-reports", prefix: "/sites/:id", aot: false })
    .use(authPlugin(auth))
    .guard({ optionalAuth: true })
    .onParse(parseJsonBody)
    .derive(({ request, set }) => ({
      report: reports.forRequest(request.signal, (timing) => attachServerTiming(set.headers, timing)),
    }))
    .post("/report", ({ readerId, params, body, report }) =>
      report.query(userPrincipal(readerId), params.id, body, true),
    )
    .get("/overview", ({ readerId, params, query, report }) =>
      report.overview(userPrincipal(readerId), params.id, query, true),
    )
    .get("/summary", ({ readerId, params, set, report }) => { set.headers["cache-control"] = "private, no-store"; return report.summary(userPrincipal(readerId), params.id, true); })
    .post("/reports/overview", ({ readerId, params, body, report }) => report.overviewCard(userPrincipal(readerId), params.id, body, true))
    .post("/reports/metrics", ({ readerId, params, body, report }) => report.overviewMetrics(userPrincipal(readerId), params.id, body, true))
    .post("/reports/current-visitors", ({ readerId, params, body, report }) => report.currentVisitors(userPrincipal(readerId), params.id, body, true))
    .post("/reports/goals", ({ readerId, params, body, report }) => report.goals(userPrincipal(readerId), params.id, body, true))
    .post("/reports/properties", ({ readerId, params, body, report }) => report.properties(userPrincipal(readerId), params.id, body, true))
    .post("/reports/property-values", ({ readerId, params, body, report }) => report.propertyValues(userPrincipal(readerId), params.id, body, true))
    .post("/reports/funnel", ({ readerId, params, body, report }) => report.funnel(userPrincipal(readerId), params.id, body, true))
    .post("/reports/explore", ({ readerId, params, body, report }) => report.explore(userPrincipal(readerId), params.id, body, true))
    .post("/reports/bots", ({ readerId, params, body, report }) => report.bots(userPrincipal(readerId), params.id, body, true))
    .post("/reports/bots/crawls", ({ readerId, params, body, report }) => report.crawls(userPrincipal(readerId), params.id, body, true))
    .post("/reports/web-vitals", ({ readerId, params, body, report }) => report.webVitals(userPrincipal(readerId), params.id, body, true))
    // Members and integration grants only: a public share page never reads error reports.
    .post("/reports/errors", ({ readerId, params, body, report }) => report.errors(userPrincipal(readerId), params.id, body))
    .post("/reports/errors/issue", ({ readerId, params, body, report }) => report.errorIssue(userPrincipal(readerId), params.id, body))
    .post("/reports/pages/details", ({ readerId, params, body, report }) => report.details(userPrincipal(readerId), params.id, body, "pages", true))
    .post("/reports/events/details", ({ readerId, params, body, report }) => report.details(userPrincipal(readerId), params.id, body, "events", true))
    .post("/reports/sessions/details", ({ readerId, params, body, report }) => report.details(userPrincipal(readerId), params.id, body, "sessions", true))
    .post("/reports/realtime/activity", ({ readerId, params, body, report }) => report.details(userPrincipal(readerId), params.id, body, "realtime", true))
    .post("/reports/sessions/timeline", ({ readerId, params, body, report }) => report.sessionTimeline(userPrincipal(readerId), params.id, body, true));
  // Register fixed resources, never a client-selected report or dimension route.
  for (const dimension of Object.keys(breakdownCardPaths) as (keyof typeof breakdownCardPaths)[]) {
    app.post(breakdownCardPaths[dimension], ({ readerId, params, body, report }) =>
      report.breakdown(userPrincipal(readerId), params.id, body, dimension, true));
  }
  for (const dimension of Object.keys(webVitalCardPaths) as (keyof typeof webVitalCardPaths)[]) {
    app.post(webVitalCardPaths[dimension], ({ readerId, params, body, report }) =>
      report.webVitalsBreakdown(userPrincipal(readerId), params.id, body, dimension, true));
  }
  return app;
}
