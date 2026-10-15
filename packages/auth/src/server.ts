import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { schema, type ControlDatabase } from "@evumi/db";
import { mcp } from "@better-auth/mcp";
import { createAuthEndpoint } from "better-auth/api";
import { getOAuthProviderApi } from "@better-auth/oauth-provider";
import { z } from "zod";
export {
  verifyOAuthQueryParams,
  oauthProviderAuthServerMetadata,
} from "@better-auth/oauth-provider";
export const MCP_SCOPES = ["analytics:read", "offline_access"];
export function createAuth(
  db: ControlDatabase,
  opts: { appUrl: string; authSecret: string; allowSignup: boolean },
) {
  const oauthOptions = {
    loginPage: "/login",
    consentPage: "/oauth/consent",
    resource: new URL("/api/mcp", opts.appUrl).href,
    scopes: MCP_SCOPES,
    grantTypes: ["authorization_code", "refresh_token"] as (
      | "authorization_code"
      | "refresh_token"
    )[],
    disableJwtPlugin: true,
    allowDynamicClientRegistration: true,
    allowUnauthenticatedClientRegistration: true,
    clientRegistrationDefaultScopes: MCP_SCOPES,
    accessTokenExpiresIn: 3600,
    refreshTokenExpiresIn: 30 * 86400,
    refreshTokenReuseInterval: 0,
    clientPrivileges: async () => false,
  };
  return betterAuth({
    appName: "Evumi",
    baseURL: opts.appUrl,
    basePath: "/api/auth",
    secret: opts.authSecret,
    database: drizzleAdapter(db.orm, { provider: "sqlite", schema }),
    emailAndPassword: {
      enabled: true,
      disableSignUp: !opts.allowSignup,
      minPasswordLength: 12,
    },
    trustedOrigins: [opts.appUrl],
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            if (!db.teams(user.id).length)
              db.createTeam(user.id, `${user.name}的团队`);
          },
        },
      },
    },
    advanced: {
      // Preserve existing sessions across the product rename.
      cookiePrefix: "mizu",
      ipAddress: { disableIpTracking: true },
      defaultCookieAttributes: {
        httpOnly: true,
        secure: opts.appUrl.startsWith("https:"),
        sameSite: "lax",
      },
    },
    rateLimit: { enabled: true },
    plugins: [
      mcp(oauthOptions),
      {
        id: "evumi-mcp-verification",
        endpoints: {
          // Internal provider verification checks expiry, revocation, client and session on every request.
          // SERVER_ONLY prevents this capability from becoming a public introspection bypass.
          verifyMcpAccessToken: createAuthEndpoint(
            "/evumi/verify-mcp",
            {
              method: "POST",
              body: z.object({ token: z.string().min(1).max(8192) }),
              metadata: { SERVER_ONLY: true },
            },
            async (ctx) =>
              getOAuthProviderApi(ctx, oauthOptions).requireActiveAccessToken(
                ctx.body.token,
              ),
          ),
        },
      },
    ],
  });
}
