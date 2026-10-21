import { Elysia } from "elysia";
import { oauthProviderAuthServerMetadata, MCP_SCOPES } from "@evumi/auth/server";
import { McpService } from "../services/mcp";
import { authPlugin } from "../plugins/auth";
import { parseJsonBody } from "../middleware/json-body";
import { HttpError } from "@evumi/shared";
import type { ServerServices } from "../services";

export function mcpModule(services: ServerServices) {
  const mcp = new McpService(services);
  const metadata = oauthProviderAuthServerMetadata(services.auth);
  const resource = () => ({
    resource: mcp.resource,
    resource_name: "Evumi",
    authorization_servers: [new URL("/api/auth", services.config.appUrl).href],
    scopes_supported: MCP_SCOPES.filter(s=>s!=="offline_access"),
    bearer_methods_supported: ["header"],
  });
  return new Elysia({ name: "evumi-mcp", aot: false })
    .get("/.well-known/oauth-protected-resource", resource)
    .get("/.well-known/oauth-protected-resource/api/mcp", resource)
    .get("/.well-known/oauth-authorization-server/api/auth", ({ request }) =>
      metadata(request),
    )
    .get("/api/mcp", ({ request }) => mcp.handle(request))
    .delete("/api/mcp", ({ request }) => mcp.handle(request), { parse: () => ({}) })
    .post("/api/mcp", ({ request }) => mcp.handle(request), {
      parse: () => ({}),
    })
    .use(
      new Elysia({
        name: "evumi-mcp-management",
        prefix: "/api/mcp",
        aot: false,
      })
        .use(authPlugin(services.auth))
        .guard({ auth: true })
        .onParse(parseJsonBody)
        .post("/consent-context", ({ user, request, body }) => {
          if (
            !body ||
            typeof body !== "object" ||
            !("oauth_query" in body) ||
            typeof body.oauth_query !== "string" ||
            body.oauth_query.length > 16384
          )
            throw new HttpError(400, "Invalid authorization request");
          return mcp.consentInfo(user.id, request.headers, body.oauth_query);
        })
        .post("/consent", ({ user, request, body }) =>
          mcp.consent(user.id, request, body),
        )
        .get("/connections", ({ user }) => ({
          endpoint: mcp.resource,
          connections: mcp.connections(user.id),
        }))
        .delete("/connections/:clientId", ({ user, params }) =>
          mcp.revoke(user.id, params.clientId),
        ),
    );
}
