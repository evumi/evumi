import { parseUserAvatar, notificationScopes } from "@evumi/shared";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { forgetTrustedDevices, schema, type ControlDatabase } from "@evumi/db";
import { mcp } from "@better-auth/mcp";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { getOAuthProviderApi } from "@better-auth/oauth-provider";
import { z } from "zod";
import { OIDC_PROVIDER_ID, oidcConfigFromEnv, type OidcConfig } from "@evumi/shared/oidc";
import { oidcAccountHooks, oidcPlugin, oidcValidateUserInfo } from "./oidc";
import { organizationPlugin } from "./organization";
import { organizationGuard } from "./organization-guard";
import { assertTwoFactorPluginOrder, twoFactorPlugin, twoFactorRateLimits } from "./two-factor";
import { defaultTeamName } from './default-team-name';
import { SDK_SCOPES, sdkRegistrationPlugin, sdkResourceIdentifier } from "./sdk-oauth";
import { authEmailConfig, resendOtpSender, resendInvitationSender, resendTwoFactorLockoutSender, emailPlugin, limitEmailDelivery, type OtpSender, type InvitationSender, type TwoFactorLockoutSender } from "./email";
export { authEmailConfig, resendNotificationSender, type NotificationEmail, type NotificationEmailOutcome, type NotificationEmailSender } from "./email";
export {
  verifyOAuthQueryParams,
  oauthProviderAuthServerMetadata,
} from "@better-auth/oauth-provider";
export { SDK_SCOPES, sdkResourceIdentifier } from "./sdk-oauth";
export { TWO_FACTOR_REAUTH_REQUIRED, TWO_FACTOR_REAUTH_WINDOW_MS } from "./two-factor";
export { TEAM_TWO_FACTOR_REQUIRED } from "./organization-guard";
export { SSO_ONLY, SSO_ERROR_CODES, ssoBreakGlassIdentifier } from "./oidc";
export const MCP_SCOPES = ["analytics:read", "offline_access", ...notificationScopes];
const MCP_REFRESH_TOKEN_TTL = 30 * 86400;
const SDK_REFRESH_TOKEN_TTL = 90 * 86400;
/** Endpoints that authenticate an OAuth client, including by private_key_jwt. */
const CLIENT_AUTH_PATHS = new Set(["/api/auth/oauth2/token", "/api/auth/oauth2/revoke", "/api/auth/oauth2/introspect"]);
/**
 * Panel origins of active Berth enrollments. Their managed clients use a jwks_uri on the panel,
 * which Better Auth accepts only from a trusted origin. Read per request, so a deregistered or
 * disabled host stops being trusted at once.
 */
export function enrolledHostOrigins(db: ControlDatabase) {
  const rows = db.sqlite
    .query<{ panel_url: string }, []>(
      `SELECT DISTINCT e.panel_url FROM host_enrollments e JOIN "oauthClient" c ON c."clientId"=e.client_id
       WHERE e.status='active' AND (c."disabled" IS NULL OR c."disabled"=0)`,
    )
    .all();
  return rows.flatMap((row) => {
    try { return [new URL(row.panel_url).origin]; } catch { return []; }
  });
}
/** Set only by the Evumi server from the socket or trusted proxy address. */
export const AUTH_CLIENT_IP_HEADER = "x-evumi-client-ip";
export function createAuth(
  db: ControlDatabase,
  opts: {
    appUrl: string; authSecret: string; allowSignup: boolean;
    sendOtp?: OtpSender | null; sendInvitation?: InvitationSender | null;
    /** Tells an account owner their first factor was used before a second-factor lockout; null disables it. */
    sendTwoFactorLockout?: TwoFactorLockoutSender | null;
    /** OpenID Connect single sign-on; undefined reads OIDC_* from the environment, null disables it. */
    oidc?: OidcConfig | null;
    /** Discovery retry tuning for the OIDC provider (tests). */
    oidcDiscovery?: { attempts?: number; attemptTimeoutMs?: number; retryDelayMs?: number };
  },
) {
  const oidc = opts.oidc === undefined ? oidcConfigFromEnv({ ALLOW_SIGNUP: opts.allowSignup ? "true" : "false", ...process.env }) : opts.oidc;
  const mail = authEmailConfig();
  const deliverOtp = opts.sendOtp === null ? undefined : opts.sendOtp || (mail ? resendOtpSender(mail) : undefined);
  const sendOtp: OtpSender | undefined = deliverOtp && limitEmailDelivery(db, (message: Parameters<OtpSender>[0]) => deliverOtp({ ...message,
    type: message.type === 'sign-in' && !db.sqlite.query('SELECT 1 FROM user WHERE lower(email)=lower(?)').get(message.email) ? 'sign-up' : message.type,
  }));
  const deliverInvitation = opts.sendInvitation === null ? undefined : opts.sendInvitation || (mail ? resendInvitationSender(mail) : undefined);
  const sendInvitation = deliverInvitation && limitEmailDelivery(db, deliverInvitation);
  const sendTwoFactorLockout = opts.sendTwoFactorLockout === null ? undefined : opts.sendTwoFactorLockout || (mail ? resendTwoFactorLockoutSender(mail) : undefined);
  const mcpResource = new URL("/api/mcp", opts.appUrl).href;
  const sdkResource = sdkResourceIdentifier(opts.appUrl);
  const allProviderScopes = [...new Set([...MCP_SCOPES, ...SDK_SCOPES])];
  const oauthOptions = {
    loginPage: "/login",
    consentPage: "/oauth/consent",
    resource: mcpResource,
    // The global refresh TTL is the ceiling; the MCP resource caps itself at 30 days and the SDK resource inherits 90.
    resources: [
      { identifier: mcpResource, name: "Evumi MCP", allowedScopes: MCP_SCOPES, refreshTokenTtl: MCP_REFRESH_TOKEN_TTL },
      { identifier: sdkResource, name: "Evumi SDK", allowedScopes: SDK_SCOPES },
    ],
    scopes: allProviderScopes,
    grantTypes: ["authorization_code", "refresh_token"] as (
      | "authorization_code"
      | "refresh_token"
    )[],
    disableJwtPlugin: true,
    allowDynamicClientRegistration: true,
    allowUnauthenticatedClientRegistration: true,
    clientRegistrationDefaultScopes: ["analytics:read", "offline_access"],
    clientRegistrationAllowedScopes: allProviderScopes,
    accessTokenExpiresIn: 3600,
    refreshTokenExpiresIn: SDK_REFRESH_TOKEN_TTL,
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
      // Every password reset endpoint (token link, email code) calls this; trust in remembered
      // browsers ends with the old password.
      onPasswordReset: async ({ user }) => { forgetTrustedDevices(db.sqlite, user.id); },
    },
    // Enrolled hosts are trusted only where a client authenticates, never for redirects, CSRF or
    // client registration, so dynamically registered clients cannot point jwks_uri at them.
    // Failures of the OIDC redirect flow (state, nonce, a refused account) land on the sign-in page.
    onAPIError: { errorURL: new URL("/login", opts.appUrl).href },
    ...(oidc ? { user: { validateUserInfo: oidcValidateUserInfo(db, oidc) } } : {}),
    trustedOrigins: async (request?: Request) =>
      request && CLIENT_AUTH_PATHS.has(new URL(request.url).pathname)
        ? [opts.appUrl, ...enrolledHostOrigins(db)]
        : [opts.appUrl],
    hooks: { before: organizationGuard(db) },
    databaseHooks: {
      ...(oidc ? { account: oidcAccountHooks(db) } : {}),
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
    rateLimit: { enabled: true, customRules: twoFactorRateLimits },
    plugins: [
      organizationPlugin({ db, appUrl: opts.appUrl, sendInvitation }),
      ...(sendOtp ? [emailPlugin(opts.allowSignup, sendOtp, db)] : []),
      // Before the OAuth provider: its after hook resumes /oauth2/authorize from any new
      // session cookie, so the second-factor challenge must withdraw that session first.
      // Asserted below, so a reordering fails at startup.
      twoFactorPlugin(db, opts.appUrl, { sendLockout: sendTwoFactorLockout }),
      // After two-factor, so its challenge withdraws the new session before this redirects the callback.
      ...(oidc ? [oidcPlugin(db, oidc, opts.appUrl, opts.oidcDiscovery)] : []),
      mcp(oauthOptions),
      sdkRegistrationPlugin(opts.appUrl, db, MCP_SCOPES),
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
  assertTwoFactorPluginOrder(auth.options.plugins);
  /** Single sign-on state for the sign-in page and /health/ready; never contains the client secret. */
  const sso = {
    config: oidc,
    /** False while discovery has not produced a usable provider. */
    ready: async () => !!oidc && (await auth.$context).socialProviders.some(provider => provider.id === OIDC_PROVIDER_ID),
  };
  return Object.assign(auth, { sso });
}
