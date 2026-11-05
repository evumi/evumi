import { APIError, createAuthMiddleware } from "better-auth/api";
import type { ControlDatabase } from "@evumi/db";

export const SDK_SCOPES = ["reports:read", "sites:write", "offline_access"];
export const SDK_HOST_SOFTWARE_ID = "evumi-analytics-host";

const SDK_ONLY_SCOPES = new Set(["reports:read", "sites:write"]);
const SDK_HOST_DEFAULT_SCOPES = ["reports:read", "offline_access"];
const SDK_HOST_AUTH_METHODS = new Set(["client_secret_basic", "private_key_jwt"]);
const SDK_HOST_GRANT_TYPES = ["authorization_code", "refresh_token"];
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function sdkResourceIdentifier(appUrl: string) {
  return new URL("/api/sdk", appUrl).href;
}

const invalidMetadata = (description: string) =>
  new APIError("BAD_REQUEST", { error: "invalid_client_metadata", error_description: description });

const sameMembers = (value: unknown, expected: string[]) =>
  Array.isArray(value) && value.length === expected.length && expected.every((item) => value.includes(item));

const isRegistration = (ctx: { path?: string }) => ctx.path === "/oauth2/register";

// The provider validates registrations against one allowed list and stores that whole list as the client's
// scope ceiling. Evumi narrows the stored ceiling afterwards: SDK hosts keep what they asked for, and every
// other client keeps the scopes it had before SDK scopes existed.
export function sdkRegistrationGuard(appUrl: string) {
  const allowLocalHttp = !appUrl.startsWith("https:");
  const redirectAllowed = (value: unknown, native: boolean) => {
    if (typeof value !== "string") return false;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return false;
    }
    if (url.hash) return false;
    if (url.protocol === "https:") return true;
    return native && allowLocalHttp && url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  };
  return createAuthMiddleware(async (ctx) => {
    const body = ctx.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== "object") return;
    const scopes = typeof body.scope === "string" ? body.scope.split(" ").filter(Boolean) : [];
    if (body.software_id !== SDK_HOST_SOFTWARE_ID) {
      if (scopes.some((scope) => SDK_ONLY_SCOPES.has(scope)))
        throw invalidMetadata("requested scope is reserved for Evumi SDK hosts");
      return;
    }
    const method = body.token_endpoint_auth_method ?? "client_secret_basic";
    if (typeof method !== "string" || !SDK_HOST_AUTH_METHODS.has(method))
      throw invalidMetadata("Evumi SDK hosts authenticate with client_secret_basic or private_key_jwt");
    const grantTypes = body.grant_types ?? SDK_HOST_GRANT_TYPES;
    if (!sameMembers(grantTypes, SDK_HOST_GRANT_TYPES))
      throw invalidMetadata("Evumi SDK hosts use authorization_code and refresh_token only");
    const responseTypes = body.response_types ?? ["code"];
    if (!sameMembers(responseTypes, ["code"])) throw invalidMetadata("Evumi SDK hosts use the code response type");
    const requested = scopes.length ? scopes : SDK_HOST_DEFAULT_SCOPES;
    if (!requested.every((scope) => SDK_SCOPES.includes(scope)))
      throw invalidMetadata("requested scope is not available to Evumi SDK hosts");
    const native = body.application_type === "native";
    if (!Array.isArray(body.redirect_uris) || !body.redirect_uris.length || !body.redirect_uris.every((uri) => redirectAllowed(uri, native)))
      throw invalidMetadata("redirect_uris must be HTTPS, or loopback HTTP for native clients in development");
    return {
      context: {
        body: {
          ...body,
          token_endpoint_auth_method: method,
          grant_types: SDK_HOST_GRANT_TYPES,
          response_types: ["code"],
          scope: requested.join(" "),
        },
      },
    };
  });
}

const narrowRegisteredScopes = (db: ControlDatabase, nonSdkScopes: string[], sdkResource: string) =>
  createAuthMiddleware(async (ctx) => {
    const returned = ctx.context.returned as { client_id?: unknown; scope?: unknown } | undefined;
    if (!returned || typeof returned.client_id !== "string") return;
    const row = db.sqlite
      .query('SELECT "softwareId" FROM "oauthClient" WHERE "clientId" = ?')
      .get(returned.client_id) as { softwareId: string | null } | null;
    if (!row) return;
    const body = ctx.body as { scope?: unknown } | undefined;
    const requested = typeof body?.scope === "string" ? body.scope.split(" ").filter(Boolean) : [];
    const sdkHost = row.softwareId === SDK_HOST_SOFTWARE_ID;
    const scopes = sdkHost ? (requested.length ? requested : SDK_HOST_DEFAULT_SCOPES) : nonSdkScopes;
    const scope = scopes.join(" ");
    db.sqlite
      .query('UPDATE "oauthClient" SET "scopes" = ? WHERE "clientId" = ?')
      .run(JSON.stringify(scopes), returned.client_id);
    if (sdkHost)
      db.sqlite
        .query(
          'INSERT OR IGNORE INTO "oauthClientResource" (id, "clientId", "resourceId", "createdAt") VALUES (?, ?, ?, ?)',
        )
        .run(crypto.randomUUID(), returned.client_id, sdkResource, Date.now());
    return { ...returned, scope };
  });

export function sdkRegistrationPlugin(appUrl: string, db: ControlDatabase, nonSdkScopes: string[]) {
  return {
    id: "evumi-sdk-registration",
    hooks: {
      before: [{ matcher: isRegistration, handler: sdkRegistrationGuard(appUrl) }],
      after: [{ matcher: isRegistration, handler: narrowRegisteredScopes(db, nonSdkScopes, sdkResourceIdentifier(appUrl)) }],
    },
  };
}
