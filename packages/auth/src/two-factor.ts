import { createHmac, timingSafeEqual } from "node:crypto";
import { twoFactor } from "better-auth/plugins";
import { APIError, createAuthEndpoint, createAuthMiddleware, getSessionFromCtx, sessionMiddleware } from "better-auth/api";
import { generateRandomString, symmetricDecrypt } from "better-auth/crypto";
import { forgetTrustedDevices, type ControlDatabase } from "@evumi/db";
import type { TwoFactorLockoutSender } from "./email";

/** A passwordless account may change its second factor this long after signing in. */
export const TWO_FACTOR_REAUTH_WINDOW_MS = 10 * 60_000;
export const TWO_FACTOR_REAUTH_REQUIRED = "TWO_FACTOR_REAUTH_REQUIRED";
export const TWO_FACTOR_TRUST_DEVICE_SECONDS = 30 * 86400;
/** A full session verifying a code after enrollment: Better Auth would not rate limit it. */
export const TWO_FACTOR_ALREADY_VERIFIED = "TWO_FACTOR_ALREADY_VERIFIED";
/**
 * Consecutive lockouts last 15 minutes, 1 hour, then 24 hours each. Better Auth locks after 10
 * failures for the first duration and clears the lock when it expires; the level survives that
 * and is reset only by a verified code, so a known password yields about 10 guesses a day.
 */
export const TWO_FACTOR_LOCKOUT_MS = [15 * 60_000, 60 * 60_000, 24 * 60 * 60_000] as const;
const TOTP_PERIOD_MS = 30_000;
/** Strict per-address limits for second-factor guesses, on top of the per-challenge and per-account lockouts. */
export const twoFactorRateLimits = {
  "/two-factor/verify-totp": { window: 60, max: 5 },
  "/two-factor/verify-backup-code": { window: 60, max: 5 },
};
/** The only endpoints that may turn a pending second-factor challenge into a session. */
const COMPLETION_PATHS = new Set(["/two-factor/verify-totp", "/two-factor/verify-backup-code"]);
/** Endpoints that change or reveal the second factor; they need a password or a recent sign-in. */
const REAUTH_PATHS = new Set(["/two-factor/enable", "/two-factor/disable", "/two-factor/generate-backup-codes", "/two-factor/get-totp-uri"]);
/**
 * Endpoints after which devices trusted to skip the second factor are forgotten: a password
 * change and signing out of sessions. Password resets use Better Auth's onPasswordReset callback
 * (see createAuth), which every reset endpoint calls.
 */
const FORGET_TRUST_PATHS = new Set(["/change-password", "/set-password", "/revoke-sessions", "/revoke-other-sessions"]);
const TWO_FACTOR_COOKIE = "two_factor", TRUST_DEVICE_COOKIE = "trust_device";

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

/**
 * The plugin that resumes /oauth2/authorize from a new session cookie must run its after hook
 * after the second-factor challenge has withdrawn that session; hooks run in plugin order.
 */
export function assertTwoFactorPluginOrder(plugins: readonly { id: string }[]) {
  const twoFactorIndex = plugins.findIndex(plugin => plugin.id === "two-factor");
  const providerIndex = plugins.findIndex(plugin => plugin.id === "oauth-provider");
  if (twoFactorIndex === -1) throw new Error("The two-factor plugin is not registered.");
  if (providerIndex !== -1 && providerIndex < twoFactorIndex)
    throw new Error("The two-factor plugin must be registered before the OAuth provider (mcp), or OAuth authorization could resume before the second factor.");
  // The OIDC callback's redirect to the second-factor page runs after the challenge has withdrawn the session.
  const oidcIndex = plugins.findIndex(plugin => plugin.id === "generic-oauth");
  if (oidcIndex !== -1 && oidcIndex < twoFactorIndex)
    throw new Error("The two-factor plugin must be registered before the OpenID Connect plugin, or its callback could skip the second factor.");
}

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

/** RFC 4226 HOTP as Better Auth computes it: HMAC-SHA1 keyed with the secret's UTF-8 bytes, 6 digits. */
function hotp(secret: string, counter: number) {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac("sha1", secret).update(message).digest();
  const offset = hmac[hmac.length - 1]! & 15;
  return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
/** The step in t-1..t+1 the code belongs to (the window Better Auth accepts), latest first. */
export function matchingTotpStep(secret: string, code: string, now = Date.now()) {
  if (!/^\d{6}$/.test(code)) return undefined;
  const current = Math.floor(now / TOTP_PERIOD_MS), given = Buffer.from(code);
  let match: number | undefined;
  for (let step = current + 1; step >= current - 1; step--)
    if (timingSafeEqual(Buffer.from(hotp(secret, step)), given) && match === undefined) match = step;
  return match;
}
/** Better Auth's trusted-device token: HMAC-SHA256 of "userId!identifier", base64url without padding. */
function trustToken(secret: string, userId: string, identifier: string) {
  return createHmac("sha256", secret).update(`${userId}!${identifier}`).digest("base64url");
}
function sameText(a: string, b: string) {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
const invalidCode = () => new APIError("UNAUTHORIZED", { code: "INVALID_CODE", message: "Invalid code" });

/** Who a second-factor verification is for, resolved before Better Auth handles it. */
type Verification = { userId: string; enrollment: boolean; sessionToken?: string };
const verifications = new WeakMap<object, Verification>();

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
export function twoFactorPlugin(db: ControlDatabase, appUrl: string, options: { sendLockout?: TwoFactorLockoutSender } = {}) {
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
  const levels = TWO_FACTOR_LOCKOUT_MS.map((ms, level) => level === TWO_FACTOR_LOCKOUT_MS.length - 1 ? `ELSE ${ms}` : `WHEN ${level} THEN ${ms}`).join(" ");
  const lockFor = `CASE lockout_level ${levels} END`;

  /**
   * Claim the code's time step for the account before Better Auth verifies it. A step at or
   * before the last accepted one is refused, so a code works once, across challenges and for
   * enrollment. A code matching no step falls through, and Better Auth counts the failure.
   */
  async function claimTotpStep(ctx: { body?: { code?: unknown }; context: { secretConfig: Parameters<typeof symmetricDecrypt>[0]["key"] } }, userId: string) {
    const row = db.sqlite.query<{ secret: string; lockedUntil: number | null }, [string]>("SELECT secret, locked_until AS lockedUntil FROM two_factor WHERE user_id=?").get(userId);
    // A missing factor or a locked account: Better Auth rejects it without spending the step.
    if (!row || (row.lockedUntil ?? 0) > Date.now()) return;
    let secret: string;
    try { secret = await symmetricDecrypt({ key: ctx.context.secretConfig, data: row.secret }); } catch { return; }
    const step = matchingTotpStep(secret, typeof ctx.body?.code === "string" ? ctx.body.code : "");
    if (step === undefined) return;
    const claimed = db.sqlite.query("UPDATE two_factor SET last_totp_step=? WHERE user_id=? AND coalesce(last_totp_step,-1) < ?").run(step, userId, step).changes;
    if (!claimed) throw invalidCode();
  }

  /**
   * Better Auth has just locked the account for its fixed duration: lengthen the lock to this
   * lockout's level and tell the owner, once per lockout even when failures race.
   */
  async function escalateLockout(userId: string) {
    const now = Date.now();
    const escalated = db.sqlite.query<{ lockedUntil: number }, [number, number, string, number, number]>(
      `UPDATE two_factor SET locked_until=? + ${lockFor}, lockout_escalated_until=? + ${lockFor}, lockout_level=lockout_level + 1
       WHERE user_id=? AND locked_until > ? AND coalesce(lockout_escalated_until, 0) <= ? RETURNING locked_until AS lockedUntil`,
    ).get(now, now, userId, now, now);
    if (!escalated) {
      // A failure that raced the escalation may have reset the lock to the base duration.
      db.sqlite.query("UPDATE two_factor SET locked_until=lockout_escalated_until WHERE user_id=? AND lockout_escalated_until > ? AND locked_until < lockout_escalated_until").run(userId, now);
      return;
    }
    const email = db.sqlite.query<{ email: string }, [string]>("SELECT email FROM user WHERE id=?").get(userId)?.email;
    if (!email || !options.sendLockout) return;
    // The alert never changes the response; a delivery failure is not reported to the caller.
    try { await options.sendLockout({ email, lockedUntil: new Date(escalated.lockedUntil) }); } catch {}
  }

  return {
    ...plugin,
    endpoints: {
      ...(endpoints as typeof plugin.endpoints),
      /** Settings → Security: forget every browser trusted to skip the second factor. */
      forgetTrustedDevices: createAuthEndpoint("/two-factor/forget-trusted-devices", { method: "POST", use: [sessionMiddleware] }, async (ctx) =>
        ctx.json({ forgotten: forgetTrustedDevices(db.sqlite, ctx.context.session.user.id) })),
    },
    hooks: {
      before: [{
        matcher: (ctx: HookContext) => REAUTH_PATHS.has(ctx.path || ""),
        handler: createAuthMiddleware(async (ctx) => {
          const session = await getSessionFromCtx(ctx);
          if (!session || hasPassword(db, session.user.id)) return;
          if (Date.now() - new Date(session.session.createdAt).getTime() > TWO_FACTOR_REAUTH_WINDOW_MS)
            throw new APIError("FORBIDDEN", { code: TWO_FACTOR_REAUTH_REQUIRED, message: "Sign in again to confirm it is you." });
        }),
      }, {
        matcher: (ctx: HookContext) => COMPLETION_PATHS.has(ctx.path || ""),
        handler: createAuthMiddleware(async (ctx) => {
          const session = await getSessionFromCtx(ctx);
          let verification: Verification;
          if (session) {
            // With a full session Better Auth skips the per-challenge and account limits, so that
            // mode is kept for its one purpose: confirming a new, not yet verified authenticator.
            const verified = db.sqlite.query<{ verified: number }, [string]>("SELECT verified FROM two_factor WHERE user_id=?").get(session.user.id)?.verified;
            if (ctx.path !== "/two-factor/verify-totp" || verified)
              throw new APIError("FORBIDDEN", { code: TWO_FACTOR_ALREADY_VERIFIED, message: "Two-factor authentication is already verified for this session." });
            verification = { userId: session.user.id, enrollment: true, sessionToken: session.session.token };
          } else {
            const identifier = await ctx.getSignedCookie(ctx.context.createAuthCookie(TWO_FACTOR_COOKIE).name, ctx.context.secret);
            const pending = identifier ? await ctx.context.internalAdapter.findVerificationValue(identifier) : null;
            // No pending challenge: Better Auth rejects the request.
            if (!pending) return;
            verification = { userId: pending.value, enrollment: false };
          }
          verifications.set(ctx.context, verification);
          if (ctx.path === "/two-factor/verify-totp") await claimTotpStep(ctx, verification.userId);
        }),
      }],
      after: [
        {
          // A trusted browser skips the challenge. The record is rotated as Better Auth does, but
          // keeps its expiry: trust lasts 30 days from the verification, not from the last sign-in.
          matcher: requiresSecondFactor,
          handler: createAuthMiddleware(async (ctx) => {
            const created = ctx.context.newSession;
            if (!created) return;
            const cookie = ctx.context.createAuthCookie(TRUST_DEVICE_COOKIE, { maxAge: TWO_FACTOR_TRUST_DEVICE_SECONDS });
            const [token, identifier] = (await ctx.getSignedCookie(cookie.name, ctx.context.secret) || "").split("!");
            if (!token || !identifier || !sameText(token, trustToken(ctx.context.secret, created.user.id, identifier))) return;
            const record = await ctx.context.internalAdapter.consumeVerificationValue(identifier);
            // Anything else falls to Better Auth's challenge, which also clears the stale cookie.
            if (!record || record.value !== created.user.id) return;
            const expiresAt = new Date(record.expiresAt);
            if (expiresAt.getTime() <= Date.now()) return;
            const rotated = `trust-device-${generateRandomString(32)}`;
            await ctx.context.internalAdapter.createVerificationValue({ value: created.user.id, identifier: rotated, expiresAt });
            await ctx.setSignedCookie(cookie.name, `${trustToken(ctx.context.secret, created.user.id, rotated)}!${rotated}`, ctx.context.secret,
              { ...cookie.attributes, maxAge: Math.max(1, Math.floor((expiresAt.getTime() - Date.now()) / 1000)) });
            cleared.add(created);
          }),
        },
        { matcher: requiresSecondFactor, handler: challenge.handler },
        {
          matcher: (ctx: HookContext) => COMPLETION_PATHS.has(ctx.path || ""),
          handler: createAuthMiddleware(async (ctx) => {
            const verification = verifications.get(ctx.context);
            if (!verification) return;
            const { userId } = verification;
            if (ctx.context.returned instanceof Error) return escalateLockout(userId);
            db.sqlite.query("UPDATE two_factor SET lockout_level=0, lockout_escalated_until=NULL WHERE user_id=?").run(userId);
            if (!verification.enrollment) return;
            // Turning 2FA on signs out every other session, which was created without it. Through the
            // internal adapter so session hooks and secondary storage stay consistent. OAuth grants
            // (MCP clients, SDK hosts) are separate and stay until revoked in site settings.
            const keep = ctx.context.newSession?.session.token ?? verification.sessionToken;
            const others = (await ctx.context.internalAdapter.listSessions(userId)).map(session => session.token).filter(token => token !== keep);
            if (others.length) await ctx.context.internalAdapter.deleteSessions(others);
          }),
        },
        {
          // A new enrollment or a removal forgets every device trusted under the previous one;
          // a new secret starts with no used TOTP steps.
          matcher: (ctx: HookContext) => ctx.path === "/two-factor/enable" || ctx.path === "/two-factor/disable",
          handler: createAuthMiddleware(async (ctx) => {
            const userId = ctx.context.session?.user.id;
            if (!userId || ctx.context.returned instanceof Error) return;
            forgetTrustedDevices(db.sqlite, userId);
            if (ctx.path === "/two-factor/enable") db.sqlite.query("UPDATE two_factor SET last_totp_step=NULL WHERE user_id=?").run(userId);
          }),
        },
        {
          // A password change or signing out everywhere also ends trust in remembered browsers.
          matcher: (ctx: HookContext) => FORGET_TRUST_PATHS.has(ctx.path || ""),
          handler: createAuthMiddleware(async (ctx) => {
            const userId = ctx.context.session?.user.id;
            if (userId && !(ctx.context.returned instanceof Error)) forgetTrustedDevices(db.sqlite, userId);
          }),
        },
      ],
    },
  };
}
