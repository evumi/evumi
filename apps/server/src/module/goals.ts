import { requirePublicSection } from "@evumi/shared";
import { publicReportData } from "../services/public-reports";
import { parseJsonBody } from "../middleware/json-body";
import { Elysia } from "elysia";
import type { ServerServices } from "../services";
import { authPlugin } from "../plugins/auth";
import { siteGoals, saveGoal, deleteGoal } from "@evumi/db";
export function goalsModule(services: ServerServices) {
  const { db, auth } = services;
  return new Elysia({
    name: "evumi-goals",
    prefix: "/sites/:id/goals",
    aot: false,
  })
    .use(authPlugin(auth))
    .onParse(parseJsonBody)
    .get("", async ({ readerId, params }) => {
      const site = db.reportSite(readerId, params.id);
      requirePublicSection(site, "goals");
      return publicReportData(db, site, siteGoals(db, params.id));
    }, { optionalAuth: true })
    .guard({ auth: true })
    .post("", async ({ user, params, body }) =>
      saveGoal(db, user.id, params.id, body),
    )
    .put("/:goalId", async ({ user, params, body }) =>
      saveGoal(db, user.id, params.id, body, params.goalId),
    )
    .delete("/:goalId", async ({ user, params }) =>
      deleteGoal(db, user.id, params.id, params.goalId),
    );
}
