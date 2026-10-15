import { parseJsonBody } from "../middleware/json-body";
import { Elysia } from "elysia";
import type { ServerServices } from "../services";
import { authPlugin } from "../plugins/auth";
import { HttpError } from "@evumi/shared";
export function ceImportsModule(services: ServerServices) {
  const { ceImports, analytics, auth } = services;
  return new Elysia({
    name: "evumi-ce-imports",
    prefix: "/sites/:id/ce-imports",
    aot: false,
  })
    .use(authPlugin(auth))
    .guard({ auth: true })
    .get("", async ({ user, request, params }) => {
      if (!ceImports) throw new HttpError(503, "CE service unavailable");
      return ceImports.list(user.id, params.id, analytics);
    })
    .post(
      "",
      async ({ user, request, params }) => {
        if (!ceImports) throw new HttpError(503, "CE service unavailable");
        return ceImports.metadata(user.id, params.id, request);
      },
      { parse: () => ({}) },
    )
    .put(
      "/:runId/files/:filename",
      async ({ user, request, params, query }) => {
        if (!ceImports) throw new HttpError(503, "CE service unavailable");
        return ceImports.upload(
          user.id,
          params.id,
          params.runId,
          params.filename,
          query.offset === undefined ? NaN : Number(query.offset),
          request,
        );
      },
      { parse: () => ({}) },
    )
    .post("/:runId/complete", async ({ user, request, params }) => {
      if (!ceImports) throw new HttpError(503, "CE service unavailable");
      return ceImports.complete(user.id, params.id, params.runId);
    })
    .get("/:runId/configuration", async ({ user, request, params }) => {
      if (!ceImports) throw new HttpError(503, "CE service unavailable");
      return ceImports.configuration(
        user.id,
        params.id,
        params.runId,
        "preview",
        undefined,
        analytics,
      );
    })
    .post(
      "/:runId/configuration/:action",
      async ({ user, request, params, body }) => {
        if (!ceImports) throw new HttpError(503, "CE service unavailable");
        if (!["apply", "rollback"].includes(params.action))
          throw new HttpError(404, "CE configuration action not found");
        return ceImports.configuration(
          user.id,
          params.id,
          params.runId,
          params.action as "apply" | "rollback",
          body,
          analytics,
        );
      },
      { parse: parseJsonBody },
    )
    .post("/:runId/:action", async ({ user, request, params }) => {
      if (!ceImports) throw new HttpError(503, "CE service unavailable");
      if (!["preview", "publish", "revoke", "retry"].includes(params.action))
        throw new HttpError(404, "CE action not found");
      return ceImports.action(
        user.id,
        params.id,
        params.runId,
        params.action as "preview" | "publish" | "revoke" | "retry",
        analytics,
      );
    });
}
