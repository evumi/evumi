import { parseJsonBody } from "../middleware/json-body";
import { Elysia } from "elysia";
import type { ServerServices } from "../services";
import { authPlugin } from "../plugins/auth";
import { HttpError } from "@evumi/shared";
export function importsModule(services: ServerServices) {
  const { imports, analytics, auth } = services;
  return new Elysia({
    name: "evumi-imports",
    prefix: "/sites/:id/imports",
    aot: false,
  })
    .use(authPlugin(auth))
    .guard({ auth: true })
    .get("", async ({ user, request, params }) => {
      if (!imports) throw new HttpError(503, "Import service unavailable");
      return imports.list(user.id, params.id, analytics);
    })
    .post(
      "",
      async ({ user, request, params, body }) => {
        if (!imports) throw new HttpError(503, "Import service unavailable");
        return imports.create(user.id, params.id, body);
      },
      { parse: parseJsonBody },
    )
    .put(
      "/:runId/upload",
      async ({ user, request, params }) => {
        if (!imports) throw new HttpError(503, "Import service unavailable");
        return imports.upload(user.id, params.id, params.runId, request);
      },
      { parse: () => ({}) },
    )
    .post(
      "/report",
      async ({ user, request, params, body }) => {
        if (!imports) throw new HttpError(503, "Import service unavailable");
        return imports.report(user.id, params.id, body, analytics);
      },
      { parse: parseJsonBody },
    )
    .post("/:runId/:action", async ({ user, request, params }) => {
      if (!imports) throw new HttpError(503, "Import service unavailable");
      if (!["preview", "publish", "revoke", "retry"].includes(params.action))
        throw new HttpError(404, "Import action not found");
      return imports.action(
        user.id,
        params.id,
        params.runId,
        params.action as "preview" | "publish" | "revoke" | "retry",
        analytics,
      );
    });
}
