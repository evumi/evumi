import { parseJsonBody } from "../middleware/json-body";
import { Elysia } from "elysia";
import { authPlugin } from "../plugins/auth";
import { ReportService } from "../services/reports";
import type { ServerServices } from "../services";
export function reportsModule({ auth, db, analytics }: ServerServices) {
  const reports = new ReportService(db, analytics);
  return new Elysia({ name: "evumi-reports", prefix: "/sites/:id", aot: false })
    .use(authPlugin(auth))
    .guard({ auth: true })
    .onParse(parseJsonBody)
    .post("/report", ({ user, params, body }) =>
      reports.query(user.id, params.id, body),
    )
    .get("/overview", ({ user, params, query }) =>
      reports.overview(user.id, params.id, query),
    )
    .get("/summary", ({ user, params }) => reports.summary(user.id, params.id));
}
