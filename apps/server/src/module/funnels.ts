import { parseJsonBody } from "../middleware/json-body";
import { Elysia } from "elysia";
import type { ServerServices } from "../services";
import { authPlugin } from "../plugins/auth";
import { object } from "@evumi/shared";
export function funnelsModule(services: ServerServices) {
  const { db, auth } = services;
  return new Elysia({
    name: "evumi-funnels",
    prefix: "/sites/:id/funnels",
    aot: false,
  })
    .use(authPlugin(auth))
    .guard({ auth: true })
    .onParse(parseJsonBody)
    .get("", async ({ user, params }) => db.funnels(user.id, params.id))
    .post("", async ({ user, params, body }) => {
      const i = object(body);
      return db.saveFunnel(user.id, params.id, {
        name: i.name,
        definition: i.definition,
      });
    })
    .put("/:funnelId", async ({ user, params, body }) => {
      const i = object(body);
      return db.saveFunnel(user.id, params.id, {
        id: params.funnelId,
        version: Number(i.version),
        name: i.name,
        definition: i.definition,
      });
    })
    .delete("/:funnelId", async ({ user, params }) =>
      db.archiveFunnel(user.id, params.id, params.funnelId),
    );
}
