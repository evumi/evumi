import { parseJsonBody } from "../middleware/json-body";
import { Elysia } from "elysia";
import type { ServerServices } from "../services";
import { authPlugin } from "../plugins/auth";
import { createApiKey, listApiKeys, revokeApiKey } from "@evumi/db";
export function apiKeysModule(services: ServerServices) {
  const { db, auth } = services;
  return new Elysia({
    name: "evumi-api-keys",
    prefix: "/teams/:teamId/api-keys",
    aot: false,
  })
    .use(authPlugin(auth))
    .guard({ auth: true })
    .onParse(parseJsonBody)
    .get("", async ({ user, params, set }) => {
      set.headers["cache-control"] = "no-store";
      return listApiKeys(db, user.id, params.teamId);
    })
    .post("", async ({ user, params, body, set }) => {
      set.headers["cache-control"] = "no-store";
      return createApiKey(db, user.id, params.teamId, body);
    })
    .delete("/:keyId", async ({ user, params }) =>
      revokeApiKey(db, user.id, params.teamId, params.keyId),
    );
}
