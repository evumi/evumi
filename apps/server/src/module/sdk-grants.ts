import { Elysia } from "elysia";
import { authPlugin } from "../plugins/auth";
import { parseJsonBody } from "../middleware/json-body";
import { SdkGrantService } from "../services/sdk-grants";
import type { ServerServices } from "../services";

export function sdkGrantsModule(services: ServerServices) {
  const grants = new SdkGrantService(services);
  return new Elysia({ name: "evumi-sdk-grants", aot: false })
    .use(authPlugin(services.auth))
    .guard({ auth: true })
    .onParse(parseJsonBody)
    .get("/sdk/consent/context", ({ user, query }) => grants.context(user.id, query))
    .post("/sdk/consent", ({ user, request, body }) => grants.consent(user.id, request, body))
    .get("/teams/:teamId/integrations", ({ user, params }) => grants.list(user.id, params.teamId))
    .patch("/teams/:teamId/integrations/:grantId", ({ user, params, body }) =>
      grants.updateSites(user.id, params.teamId, params.grantId, body),
    )
    .delete("/teams/:teamId/integrations/:grantId", ({ user, params }) =>
      grants.revoke(user.id, params.teamId, params.grantId),
    );
}
