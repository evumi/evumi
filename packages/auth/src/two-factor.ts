import { twoFactor } from "better-auth/plugins";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { forgetTrustedDevices, type ControlDatabase } from "@evumi/db";

/** A passwordless account may change its second factor this long after signing in. */
export const TWO_FACTOR_REAUTH_WINDOW_MS = 10 * 60_000;
export const TWO_FACTOR_REAUTH_REQUIRED = "TWO_FACTOR_REAUTH_REQUIRED";
export const TWO_FACTOR_TRUST_DEVICE_SECONDS = 30 * 86400;
/** Strict per-address limits for second-factor guesses, on top of the per-challenge and per-account lockouts. */
export const twoFactorRateLimits = {
  "/two-factor/verify-totp": { window: 60, max: 5 },
  "/two-factor/verify-backup-code": { window: 60, max: 5 },
};
/** The only endpoints that may turn a pending second-factor challenge into a session. */
const COMPLETION_PATHS = new Set(["/two-factor/verify-totp", "/two-factor/verify-backup-code"]);
/** Endpoints that change or reveal the second factor; they need a password or a recent sign-in. */
const REAUTH_PATHS = new Set(["/two-factor/enable", "/two-factor/disable", "/two-factor/generate-backup-codes", "/two-factor/get-totp-uri"]);

type HookContext = {
  path?: string;
  headers?: Headers;
  request?: Request;
  context: {
    newSession?: { session: { token: string }; user: { id: string; twoFactorEnabled?: boolean | null } } | null;
    session?: { session?: { token: string } | null; user: { id: string } } | null;
    authCookies: { sessionToken: { name: string } };
  };
};

function hasPassword(db: ControlDatabase, userId: string) {
  return !!db.sqlite.query("SELECT 1 FROM account WHERE user_id=? AND provider_id='credential' AND password IS NOT NULL").get(userId);
}
/** The session token the request presented, unverified. Compared only with a token minted in this request. */
function presentedSessionToken(ctx: HookContext) {
  const header = (ctx.headers ?? ctx.request?.headers)?.get("cookie");
  if (!header) return undefined;
  const name = ctx.context.authCookies.sessionToken.name + "=";
  const raw = header.split(/;\s*/).find(part => part.startsWith(name))?.slice(name.length);
  if (!raw) return undefined;
  try { return decodeURIComponent(raw).split(".")[0]; } catch { return undefined; }
}
/**
 * Deny by default: any endpoint that mints a session for an account with 2FA enabled gets the
 * challenge, unless it is the second-factor verification itself or the request already carried a
 * full session for the same account: a sliding refresh re-issues the presented token, and a
 * rotation (password change, disabling 2FA) replaces the session the request authenticated with.
 * This covers password and email-code sign-in and any sign-in method added later, not just
 * Better Auth's built-in list of credential paths.
 */
export function requiresSecondFactor(ctx: HookContext) {
  const created = ctx.context.newSession;
  if (!created?.user?.twoFactorEnabled || cleared.has(created)) return false;
  const required = !COMPLETION_PATHS.has(ctx.path || "") && !continuesSession(ctx, created);
  // The OAuth provider re-dispatches /oauth2/authorize after a sign-in with the same new session;
  // a session this hook already let through must not be challenged again inside that dispatch.
  if (!required) cleared.add(created);
  return required;
}
const cleared = new WeakSet<object>();
function continuesSession(ctx: HookContext, created: NonNullable<HookContext["context"]["newSession"]>) {
  const presented = presentedSessionToken(ctx);
  if (!presented) return false;
  if (presented === created.session.token) return true;
  // Only a session resolved from the request's own cookie counts, never one a hook attached later.
  const current = ctx.context.session;
  return current?.session?.token === presented && current.user.id === created.user.id;
}

/**
 * TOTP two-factor authentication on Better Auth's twoFactor plugin. Only the authenticator
 * method and backup codes are offered; secrets and backup codes are sealed with the auth secret.
 *
 * Passwordless accounts (email-code sign-in) cannot re-enter a password, so Better Auth's
 * `allowPasswordless` is paired with a recent-sign-in check: enabling, disabling, regenerating
 * backup codes and reading the TOTP URI require a session created within the last 10 minutes,
 * which for such an account means the mailbox (and, once enabled, the second factor) was just
 * proven. Accounts with a password must enter it, as Better Auth requires.
 */
export function twoFactorPlugin(db: ControlDatabase, appUrl: string) {
  const plugin = twoFactor({
    issuer: `Evumi (${new URL(appUrl).hostname})`,
    allowPasswordless: true,
    trustDeviceMaxAge: TWO_FACTOR_TRUST_DEVICE_SECONDS,
    twoFactorCookieMaxAge: 600,
    backupCodeOptions: { amount: 10, length: 10, storeBackupCodes: "encrypted" },
    accountLockout: { enabled: true, maxFailedAttempts: 10, durationSeconds: 900 },
  });
  const challenge = plugin.hooks.after[0]!;
  // Email/SMS second-factor codes are not offered; keep their endpoints unreachable.
  const { sendTwoFactorOTP: _send, verifyTwoFactorOTP: _verify, ...endpoints } = plugin.endpoints;
  return {
    ...plugin,
    endpoints: endpoints as typeof plugin.endpoints,
    hooks: {
      before: [{
        matcher: (ctx: HookContext) => REAUTH_PATHS.has(ctx.path || ""),
        handler: createAuthMiddleware(async (ctx) => {
          const session = await getSessionFromCtx(ctx);
          if (!session || hasPassword(db, session.user.id)) return;
          if (Date.now() - new Date(session.session.createdAt).getTime() > TWO_FACTOR_REAUTH_WINDOW_MS)
            throw new APIError("FORBIDDEN", { code: TWO_FACTOR_REAUTH_REQUIRED, message: "Sign in again to confirm it is you." });
        }),
      }],
      after: [
        { matcher: requiresSecondFactor, handler: challenge.handler },
        {
          // A new enrollment or a removal forgets every device trusted under the previous one.
          matcher: (ctx: HookContext) => ctx.path === "/two-factor/enable" || ctx.path === "/two-factor/disable",
          handler: createAuthMiddleware(async (ctx) => {
            const userId = ctx.context.session?.user.id;
            if (userId && !(ctx.context.returned instanceof Error)) forgetTrustedDevices(db.sqlite, userId);
          }),
        },
      ],
    },
  };
}
