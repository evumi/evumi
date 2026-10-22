import { parseUserAvatar, notificationScopes } from "@evumi/shared";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { schema, type ControlDatabase } from "@evumi/db";
import { mcp } from "@better-auth/mcp";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { getOAuthProviderApi } from "@better-auth/oauth-provider";
import { z } from "zod";
import { organizationPlugin } from "./organization";
import { organizationReadGuard } from "./organization-guard";
import { defaultTeamName } from './default-team-name';
import { authEmailConfig, resendOtpSender, resendInvitationSender, emailPlugin, limitEmailDelivery, type OtpSender, type InvitationSender } from "./email";
export { authEmailConfig, resendNotificationSender, type NotificationEmail, type NotificationEmailOutcome, type NotificationEmailSender } from "./email";
export {
  verifyOAuthQueryParams,
  oauthProviderAuthServerMetadata,
} from "@better-auth/oauth-provider";
export const MCP_SCOPES = ["analytics:read", "offline_access", ...notificationScopes];
/** Set only by the Evumi server from the socket or trusted proxy address. */
export const AUTH_CLIENT_IP_HEADER = "x-evumi-client-ip";
export function createAuth(
  db: ControlDatabase,
  opts: { appUrl: string; authSecret: string; allowSignup: boolean; sendOtp?: OtpSender | null; sendInvitation?: InvitationSender | null },
) {
  const mail = authEmailConfig();
  const deliverOtp = opts.sendOtp === null ? undefined : opts.sendOtp || (mail ? resendOtpSender(mail) : undefined);
  const sendOtp: OtpSender | undefined = deliverOtp && limitEmailDelivery(db, (message: Parameters<OtpSender>[0]) => deliverOtp({ ...message,
    type: message.type === 'sign-in' && !db.sqlite.query('SELECT 1 FROM user WHERE lower(email)=lower(?)').get(message.email) ? 'sign-up' : message.type,
  }));
  const deliverInvitation = opts.sendInvitation === null ? undefined : opts.sendInvitation || (mail ? resendInvitationSender(mail) : undefined);
  const sendInvitation = deliverInvitation && limitEmailDelivery(db, deliverInvitation);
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
    clientRegistrationDefaultScopes: ["analytics:read", "offline_access"],
    clientRegistrationAllowedScopes: MCP_SCOPES,
    accessTokenExpiresIn: 3600,
    refreshTokenExpiresIn: 30 * 86400,
    refreshTokenReuseInterval: 0,
    clientPrivileges: async () => false,
  };
  let createDefaultOrganization: (user: { id: string; name: string; email: string }) => Promise<void>;
  const auth = betterAuth({
    appName: "Evumi",
    baseURL: opts.appUrl,
    basePath: "/api/auth",
    secret: opts.authSecret,
    database: drizzleAdapter(db.orm, { provider: "sqlite", schema }),
    emailAndPassword: {
      enabled: true,
      disableSignUp: !opts.allowSignup || !!sendOtp,
      minPasswordLength: 12,
      revokeSessionsOnPasswordReset: true,
    },
    trustedOrigins: [opts.appUrl],
    hooks: { before: organizationReadGuard(db) },
    databaseHooks: {
      // The address is resolved for rate limiting only; never persist it.
      session: {
        create: { before: async (session) => ({ data: { ...session, ipAddress: null } }) },
        update: { before: async (session) => ("ipAddress" in session ? { data: { ...session, ipAddress: null } } : undefined) },
      },
      user: {
        update: { before: async (user) => {
          if (user.image !== undefined && user.image !== null && !parseUserAvatar(user.image)) throw new APIError("BAD_REQUEST", { message: "Choose an Oreo avatar" });
          if (user.name !== undefined) {
            const name = user.name.trim();
            if (!name || name.length > 100) throw new APIError("BAD_REQUEST", { message: "名称须为 1–100 个字符" });
            return { data: { ...user, name } };
          }
        } },
        create: {
          after: async (user) => {
            if (!db.teams(user.id).length)
              await createDefaultOrganization(user);
          },
        },
      },
    },
    advanced: {
      // Preserve existing sessions across the product rename.
      cookiePrefix: "mizu",
      // disableIpTracking makes Better Auth skip rate limiting entirely.
      ipAddress: { ipAddressHeaders: [AUTH_CLIENT_IP_HEADER] },
      defaultCookieAttributes: {
        httpOnly: true,
        secure: opts.appUrl.startsWith("https:"),
        sameSite: "lax",
      },
    },
    rateLimit: { enabled: true },
    plugins: [
      organizationPlugin({ db, appUrl: opts.appUrl, sendInvitation }),
      ...(sendOtp ? [emailPlugin(opts.allowSignup, sendOtp, db)] : []),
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
  createDefaultOrganization = async (user) => {
    await auth.api.createOrganization({ body: {
      name: defaultTeamName(user),
      slug: `team-${crypto.randomUUID()}`,
      userId: user.id,
    } });
  };
  return auth;
}
