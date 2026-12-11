import type { BetterAuthPlugin } from "better-auth";
import { genericOAuth } from "better-auth/plugins";
import { APIError, createAuthMiddleware } from "better-auth/api";
import type { ControlDatabase } from "@evumi/db";
import { OIDC_PROVIDER_ID, oidcDiscoveryUrl, type OidcConfig } from "@evumi/shared/oidc";

/** Refusal code for password and email-code sign-in while OIDC_ONLY is set. */
export const SSO_ONLY = "SSO_ONLY";
/** Better Auth's `error` query values this module adds to the sign-in page redirect. */
export const SSO_ERROR_CODES = { domain: "sso_domain_not_allowed", emailNotVerified: "sso_email_not_verified", signupDisabled: "sso_signup_disabled" } as const;
/** Identifier of the time-boxed row `bun scripts/admin.ts sso-break-glass` writes to the verification table. */
export const ssoBreakGlassIdentifier = (email: string) => `sso-break-glass:${email.trim().toLowerCase()}`;

type Claims = Record<string, unknown>;
const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
const EMAIL_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

function parseOidcEmail(value: unknown): { email: string; domain: string } | null {
  if (typeof value !== "string") return null;
  const email = value.toLowerCase();
  if (!email || email.length > 320 || /[\s\u0000-\u001f\u007f]/.test(email)) return null;
  const at = email.indexOf("@");
  if (at <= 0 || at !== email.lastIndexOf("@")) return null;
  const local = email.slice(0, at), domain = email.slice(at + 1);
  if (!local || local.length > 64 || !domain || domain.length > 255 || !EMAIL_DOMAIN_RE.test(domain)) return null;
  return { email, domain };
}

/** The payload of an ID token Better Auth has already verified (signature, issuer, audience, expiry, nonce). */
function verifiedClaims(idToken: string): Claims | null {
  try {
    const parsed = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

/**
 * Claims Evumi accepts, or null. Better Auth has verified the token against the discovery JWKS,
 * the discovered issuer and this client as audience, and bound it to the login's nonce. What it
 * does not do, and this adds: demand an ID token at all (otherwise it falls back to the
 * userinfo endpoint, which carries no nonce), require the discovered issuer to be the configured
 * one, and apply the OpenID Connect rule that a multi-audience token names this client in `azp`.
 */
export function acceptedClaims(config: OidcConfig, idToken: string | undefined): Claims | null {
  const claims = idToken ? verifiedClaims(idToken) : null;
  if (!claims) return null;
  if (typeof claims.iss !== "string" || claims.iss.replace(/\/+$/, "") !== config.issuer) return null;
  if (!text(claims.sub)) return null;
  if (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== config.clientId) return null;
  if (claims.azp !== undefined && claims.azp !== config.clientId) return null;
  return claims;
}

/** `email_verified` as providers send it: a boolean, or the string "true" (Cognito, some Azure setups). */
function emailVerified(config: OidcConfig, claim: unknown) {
  if (claim === true || claim === "true") return true;
  if (claim === undefined || claim === null) return config.assumeEmailVerified;
  return false;
}

function profileName(claims: Claims, email: string) {
  const name = text(claims.name) ?? text(claims.preferred_username) ?? email.split("@")[0] ?? email;
  return name.slice(0, 100);
}

type OidcPluginOptions = { attempts?: number; attemptTimeoutMs?: number; retryDelayMs?: number };
const sleep = (ms: number) => new Promise<null>(resolve => setTimeout(() => resolve(null), ms));
const refusal = () => new APIError("FORBIDDEN", { code: SSO_ONLY, message: "Password and email-code sign-in are disabled; sign in with single sign-on." });

const CREDENTIAL_PREFIXES = ["/sign-in/", "/sign-up/", "/email-otp/", "/forget-password", "/reset-password", "/request-password-reset"];
export const isCredentialPath = (path: string | undefined) =>
  !!path && path !== "/sign-in/social" && CREDENTIAL_PREFIXES.some(prefix => path.startsWith(prefix));

const oidcAlreadyLinkedError = () =>
  new APIError("FORBIDDEN", { code: "account_not_linked", message: "This account is already linked to a single sign-on identity." });

/** True when SQLite rejected a concurrent second OIDC link via `idx_account_oidc_user`. */
export function isOidcSingleLinkConstraintError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth++) {
    const rec = current as { code?: unknown; message?: unknown; cause?: unknown };
    const code = typeof rec.code === "string" ? rec.code : "";
    const msg = typeof rec.message === "string" ? rec.message : "";
    if (
      (code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT" || /UNIQUE constraint failed/i.test(msg)) &&
      (/account\.user_id,\s*account\.provider_id/i.test(msg) || /idx_account_oidc_user/i.test(msg))
    ) {
      return true;
    }
    current = rec.cause;
  }
  return false;
}

type OidcAdapterLike = {
  create: (...args: any[]) => Promise<any>;
  transaction?: (cb: (tx: any) => Promise<any>) => Promise<any>;
};

function wrapOidcAdapter<T extends OidcAdapterLike>(adapter: T): T {
  const create = adapter.create.bind(adapter);
  const transaction = adapter.transaction?.bind(adapter);
  return {
    ...adapter,
    create: async (...args: any[]) => {
      try {
        return await create(...args);
      } catch (error) {
        if (isOidcSingleLinkConstraintError(error)) throw oidcAlreadyLinkedError();
        throw error;
      }
    },
    ...(transaction ? { transaction: (cb: (tx: any) => Promise<any>) => transaction((tx) => cb(wrapOidcAdapter(tx))) } : {}),
  };
}

/**
 * The OpenID Connect sign-in: Better Auth's generic OAuth plugin (authorization code flow with
 * PKCE, state, discovery, nonce-bound ID tokens verified against the provider's JWKS) plus
 * Evumi's policy. The provider is registered as `oidc`, so the redirect URI is
 * `<APP_URL>/api/auth/callback/oidc`.
 *
 * Discovery runs when Better Auth initializes; an unreachable provider would otherwise be
 * skipped for the life of the process (or hang initialization), so it is retried with a
 * timeout, and `/health/ready` reports whether the provider is usable.
 */
export function oidcPlugin(db: ControlDatabase, config: OidcConfig, appUrl: string, options: OidcPluginOptions = {}): BetterAuthPlugin {
  const { attempts = 3, attemptTimeoutMs = 5000, retryDelayMs = 1000 } = options;
  const inner = genericOAuth({ config: [{
    providerId: OIDC_PROVIDER_ID,
    discoveryUrl: oidcDiscoveryUrl(config.issuer),
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    scopes: config.scopes,
    pkce: true,
    // A provider whose discovery lacks an issuer or JWKS is not registered, never used unverified.
    requireIdTokenVerification: true,
    // Accounts are keyed by issuer and subject, so a different provider can never inherit them.
    accountSubject: ({ profile }: { profile: Claims }) => `${profile.iss}|${profile.sub}`,
    async getUserInfo(tokens: { idToken?: string }) {
      const claims = acceptedClaims(config, tokens.idToken);
      const parsed = parseOidcEmail(claims?.email);
      if (!claims || !parsed) return null;
      // The IdP's picture is never used: avatars are Evumi's own.
      return { id: String(claims.sub), email: parsed.email, emailVerified: emailVerified(config, claims.email_verified), name: profileName(claims, parsed.email), image: undefined, iss: claims.iss, sub: claims.sub };
    },
  } as never] });
  const plugin = {
    ...inner,
    init: async (ctx: Parameters<NonNullable<typeof inner.init>>[0]) => {
      const wrappedAdapter = ctx.adapter ? wrapOidcAdapter(ctx.adapter as unknown as OidcAdapterLike) : undefined;
      const withAdapter = (result: Awaited<ReturnType<NonNullable<typeof inner.init>>> | null) => {
        if (!wrappedAdapter) return result ?? undefined;
        return { ...(result ?? {}), context: { ...(result?.context ?? {}), adapter: wrappedAdapter } };
      };
      let last: Awaited<ReturnType<NonNullable<typeof inner.init>>> | null = null;
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (attempt) await sleep(retryDelayMs);
        last = await Promise.race([inner.init!(ctx), sleep(attemptTimeoutMs)]);
        if (last?.context?.socialProviders?.some((provider: { id: string }) => provider.id === OIDC_PROVIDER_ID)) return withAdapter(last);
      }
      ctx.logger.error(`OpenID Connect discovery failed for ${config.issuer}; single sign-on is unavailable until the provider is reachable and Evumi restarts.`);
      return withAdapter(last);
    },
    hooks: {
      before: [{
        // A client-submitted ID token would skip the server-side state and nonce of the redirect flow.
        matcher: (ctx: { path?: string; body?: { idToken?: unknown } }) => (ctx.path === "/sign-in/social" || ctx.path === "/link-social") && !!ctx.body?.idToken,
        handler: createAuthMiddleware(async () => { throw new APIError("BAD_REQUEST", { message: "Sign in with the single sign-on redirect." }); }),
      }, {
        matcher: (ctx: { path?: string }) => config.only && isCredentialPath(ctx.path),
        handler: createAuthMiddleware(async ctx => {
          const email = (ctx.body as { email?: unknown } | undefined)?.email;
          // `bun scripts/admin.ts sso-break-glass` opens a short window for one address.
          if (typeof email === "string" && db.sqlite.query("SELECT 1 FROM verification WHERE identifier=? AND expires_at>?").get(ssoBreakGlassIdentifier(email), Date.now())) return;
          throw refusal();
        }),
      }],
      after: [{
        // The second-factor challenge answers with JSON, which a browser following the IdP's
        // redirect would show as text. Send it to the sign-in page, where the code is entered.
        matcher: (ctx: { path?: string; context: { returned?: unknown } }) =>
          !!ctx.path?.startsWith("/callback/") && (ctx.context.returned as { twoFactorRedirect?: boolean } | undefined)?.twoFactorRedirect === true,
        handler: createAuthMiddleware(async ctx => { throw ctx.redirect(new URL("/login?sso=two-factor", appUrl).href); }),
      }],
    },
  };
  // genericOAuth adds no endpoints; its init result is wider than the plugin type allows.
  return plugin as unknown as BetterAuthPlugin;
}

function pendingInvitation(db: ControlDatabase, email: string) {
  return !!db.sqlite.query("SELECT 1 FROM organization_invitations WHERE lower(email)=? AND status='pending' AND expires_at>?").get(email, Date.now());
}

/** `user.validateUserInfo`: runs on first sign-up, on linking to an existing account and on every later OIDC sign-in. */
export function oidcValidateUserInfo(db: ControlDatabase, config: OidcConfig) {
  return async ({ user, source }: { user: { id?: unknown; email?: unknown; emailVerified?: unknown }; source: { action: string; oauth?: { providerId: string } } }) => {
    if (source.oauth?.providerId !== OIDC_PROVIDER_ID) return;
    const parsed = parseOidcEmail(user.email);
    if (!parsed)
      return { error: SSO_ERROR_CODES.domain, errorDescription: "This email address is not valid." };
    if (config.allowedDomains.length && !config.allowedDomains.includes(parsed.domain))
      return { error: SSO_ERROR_CODES.domain, errorDescription: "This email domain is not allowed to sign in." };
    if (user.emailVerified !== true)
      return { error: SSO_ERROR_CODES.emailNotVerified, errorDescription: "The identity provider did not verify this email address." };
    if (source.action === "link-account") {
      const userId = text(user.id) ?? db.sqlite.query<{ id: string }, [string]>("SELECT id FROM user WHERE lower(email)=?").get(parsed.email)?.id;
      if (userId && db.sqlite.query("SELECT 1 FROM account WHERE user_id=? AND provider_id=?").get(userId, OIDC_PROVIDER_ID))
        return { error: "account_not_linked", errorDescription: "This account is already linked to a single sign-on identity." };
    }
    if (source.action === "create-user" && !config.allowSignup && !pendingInvitation(db, parsed.email))
      return { error: SSO_ERROR_CODES.signupDisabled, errorDescription: "Registration is disabled." };
  };
}

/** Evumi never calls the identity provider after sign-in, so none of its tokens are kept. */
export function oidcAccountHooks(db: ControlDatabase) {
  const TOKENS = ["accessToken", "refreshToken", "idToken", "accessTokenExpiresAt", "refreshTokenExpiresAt"] as const;
  const scrub = (account: Record<string, unknown>) => ({ data: { ...account, ...Object.fromEntries(TOKENS.filter(key => key in account).map(key => [key, null])) } });
  return {
    create: {
      before: async (account: Record<string, unknown>) => {
        if (account.providerId !== OIDC_PROVIDER_ID) return undefined;
        const userId = text(account.userId);
        if (userId && db.sqlite.query("SELECT 1 FROM account WHERE user_id=? AND provider_id=?").get(userId, OIDC_PROVIDER_ID))
          throw oidcAlreadyLinkedError();
        return scrub(account);
      },
    },
    // An update may omit the provider; credential accounts never carry provider tokens, so scrubbing any that are present is safe.
    update: { before: async (account: Record<string, unknown>) => account.providerId === undefined || account.providerId === OIDC_PROVIDER_ID ? scrub(account) : undefined },
  };
}
