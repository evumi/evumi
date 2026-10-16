import { parseJsonBody } from "../middleware/json-body";
import { Elysia } from "elysia";
import { authPlugin } from "../plugins/auth";
import { ReportService } from "../services/reports";
import type { ServerServices } from "../services";
export function reportsModule({ auth, db, analytics }: ServerServices) {
  const reports = new ReportService(db, analytics);
  return new Elysia({ name: "evumi-reports", prefix: "/sites/:id", aot: false })
    .use(authPlugin(auth))
    .guard({ optionalAuth: true })
    .onParse(parseJsonBody)
    .post("/report", ({ readerId, params, body }) =>
      reports.query(readerId, params.id, body, true),
    )
    .get("/overview", ({ readerId, params, query }) =>
      reports.overview(readerId, params.id, query, true),
    )
    .get("/summary", ({ readerId, params, set }) => { set.headers["cache-control"] = "private, no-store"; return reports.summary(readerId, params.id, true); });
}
