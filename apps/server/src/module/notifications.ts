import { Elysia } from "elysia";
import { notificationProviderDescriptors, object, string } from "@evumi/shared";
import { authPlugin } from "../plugins/auth";
import { parseJsonBody } from "../middleware/json-body";
import type { ServerServices } from "../services";
import {
  listTeamGrants,
  revokeTeamGrant,
} from "../services/notification-access";

export function notificationsModule(services: ServerServices) {
  const { notifications: n, notificationEngine: e, db } = services;
  return new Elysia({
    name: "evumi-notifications",
    prefix: "/teams/:teamId",
    aot: false,
  })
    .use(authPlugin(services.auth))
    .guard({ auth: true })
    .onParse(parseJsonBody)
    .onBeforeHandle(({ set }) => {
      set.headers["cache-control"] = "no-store";
    })
    .get("/notifications/providers", ({ user, params }) => {
      db.requireTeamAdmin(user.id, params.teamId);
      return notificationProviderDescriptors;
    })
    .get("/notifications/:kind", ({ user, params, query }) => {
      const kind = params.kind;
      if (!["channels", "rules", "deliveries"].includes(kind))
        return new Response(null, { status: 404 });
      return n.list(
        { userId: user.id },
        params.teamId,
        kind as "channels" | "rules" | "deliveries",
        {
          ...query,
          limit: query.limit ? Number(query.limit) : 25,
          offset: query.offset ? Number(query.offset) : 0,
        },
      );
    })
    .get("/notifications/channels/:id", ({ user, params }) =>
      n.getChannel({ userId: user.id }, params.teamId, params.id),
    )
    .post("/notifications/channels", ({ user, params, body }) =>
      n.createChannel({ userId: user.id }, params.teamId, body),
    )
    .patch("/notifications/channels/:id", ({ user, params, body }) =>
      n.updateChannel({ userId: user.id }, params.teamId, params.id, body),
    )
    .post("/notifications/credentials", ({ user, params, body }) =>
      n.createCredential({ userId: user.id }, params.teamId, body),
    )
    .patch("/notifications/credentials/:id", ({ user, params, body }) =>
      n.rotateCredential({ userId: user.id }, params.teamId, params.id, body),
    )
    .get("/notifications/rules/:id", ({ user, params }) =>
      n.getRule({ userId: user.id }, params.teamId, params.id),
    )
    .post("/notifications/rules", ({ user, params, body }) =>
      n.saveRule({ userId: user.id }, params.teamId, body),
    )
    .patch("/notifications/rules/:id", ({ user, params, body }) =>
      n.saveRule({ userId: user.id }, params.teamId, body, params.id),
    )
    .post("/notifications/preview", ({ user, params, body }) =>
      e.preview(
        { userId: user.id },
        params.teamId,
        string(object(body).ruleId, "ruleId"),
      ),
    )
    .post("/notifications/test", ({ user, params, body }) =>
      e.test({ userId: user.id }, params.teamId, body),
    )
    .post("/notifications/send", ({ user, params, body }) =>
      e.sendPreview({ userId: user.id }, params.teamId, body),
    )
    .get("/notifications/deliveries/:id", ({ user, params }) =>
      n.delivery({ userId: user.id }, params.teamId, params.id, true),
    )
    .post("/notifications/deliveries/:id/retry", ({ user, params, body }) =>
      e.retry({ userId: user.id }, params.teamId, params.id, body),
    )
    .get("/mcp/grants", ({ user, params, query }) =>
      listTeamGrants(db, user.id, params.teamId, {
        ...query,
        limit: query.limit ? Number(query.limit) : 25,
        offset: query.offset ? Number(query.offset) : 0,
      }),
    )
    .delete("/mcp/grants/:id", ({ user, params }) =>
      revokeTeamGrant(db, user.id, params.teamId, params.id),
    );
}
