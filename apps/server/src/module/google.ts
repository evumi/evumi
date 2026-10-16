import { parseJsonBody } from "../middleware/json-body";
import { Elysia } from "elysia";
import type { ServerServices } from "../services";
import { authPlugin } from "../plugins/auth";
import { HttpError, object } from "@evumi/shared";
export function googleModule(services: ServerServices) {
  const { google, ga4, analytics, auth } = services;
  return new Elysia({ name: "evumi-google", prefix: "", aot: false })
    .use(authPlugin(auth))
    .guard({ auth: true })
    .onParse(parseJsonBody)
    .get("/teams/:teamId/integrations/google", ({user,params,set}) => {
      set.headers["cache-control"]="no-store";
      return google.settings.status(user.id,params.teamId);
    })
    .put("/teams/:teamId/integrations/google", ({user,params,body,set}) => {
      set.headers["cache-control"]="no-store";
      return google.settings.save(user.id,params.teamId,body);
    })
    .get("/sites/:id/google", async ({ user, params }) =>
      google.status(user.id, params.id),
    )
    .post("/sites/:id/google/connect", async ({ user, params }) =>
      google.start(user.id, params.id),
    )
    .get("/sites/:id/google/properties", async ({ user, params }) =>
      google.properties(user.id, params.id),
    )
    .put("/sites/:id/google/property", async ({ user, params, body }) =>
      google.selectProperty(user.id, params.id, object(body).property),
    )
    .delete("/sites/:id/google", async ({ user, params }) =>
      google.disconnect(user.id, params.id),
    )
    .get("/sites/:id/ga4", async ({ user, params }) =>
      google.status(user.id, params.id, "ga4"),
    )
    .post("/sites/:id/ga4/connect", async ({ user, params }) =>
      google.start(user.id, params.id, "ga4"),
    )
    .delete("/sites/:id/ga4", async ({ user, params }) =>
      google.disconnect(user.id, params.id, "ga4"),
    )
    .get("/sites/:id/ga4/properties", async ({ user, params, query }) => {
      if (!ga4) throw new HttpError(503, "GA4 import service unavailable");
      return ga4.properties(user.id, params.id, query.pageToken);
    })
    .post("/sites/:id/ga4/info", async ({ user, params, body }) => {
      if (!ga4) throw new HttpError(503, "GA4 import service unavailable");
      return ga4.info(user.id, params.id, object(body).property);
    })
    .post("/sites/:id/ga4/preview", async ({ user, params, body }) => {
      if (!ga4) throw new HttpError(503, "GA4 import service unavailable");
      return ga4.preview(user.id, params.id, body, analytics);
    })
    .post("/sites/:id/ga4/import", async ({ user, params, body }) => {
      if (!ga4) throw new HttpError(503, "GA4 import service unavailable");
      return ga4.create(user.id, params.id, body, analytics);
    })
    .get("/integrations/google/callback", async ({ user, query }) =>
      Response.redirect(await google.callbackResult(user.id, query), 303),
    );
}
