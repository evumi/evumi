import { expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlDatabase, resetTwoFactor, twoFactorHardeningVersion, twoFactorVersion } from "@evumi/db";
import { createAuth } from "./server";
import type { OtpMessage, TwoFactorLockoutMessage } from "./email";
import { assertTwoFactorPluginOrder } from "./two-factor";
import { totpCode } from "../../../tests/test-fixtures/totp";

const origin = "http://localhost:8787";
const randomIp = () => `198.18.${(Math.random() * 256) | 0}.${(Math.random() * 256) | 0}`;
type Jar = Map<string, string>;
/** A code from the next 30-second step: each step is accepted once, so a second use in a test needs the next one. */
const later = (totpURI: string) => totpCode(totpURI, Date.now() + 30_000);
/** A six-digit code that matches none of the steps the server accepts now or in the next step. */
function wrongCode(totpURI: string) {
  const valid = new Set([-30_000, 0, 30_000, 60_000].map(offset => totpCode(totpURI, Date.now() + offset)));
  for (let n = 123456; ; n++) if (!valid.has(String(n))) return String(n);
}

function fixture(options: { email?: boolean; path?: string; authSecret?: string; alerts?: boolean } = {}) {
  const db = new ControlDatabase(options.path ?? ":memory:"), sent: OtpMessage[] = [], alerts: TwoFactorLockoutMessage[] = [];
  const authSecret = options.authSecret ?? crypto.randomUUID() + crypto.randomUUID();
  const auth = createAuth(db, { appUrl: origin, authSecret, allowSignup: true, sendInvitation: null,
    sendOtp: options.email ? async (message) => { sent.push(message); } : null,
    sendTwoFactorLockout: options.alerts === false ? null : async (message) => { alerts.push(message); } });
  /** Requests carry and update a cookie jar like a browser. */
  const request = async (path: string, body?: unknown, jar: Jar = new Map(), ip = randomIp()) => {
    const response = await auth.handler(new Request(origin + "/api/auth" + path, {
      method: body ? "POST" : "GET",
      headers: { origin, "content-type": "application/json", "x-evumi-client-ip": ip,
        cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; ") },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }));
    for (const cookie of response.headers.getSetCookie()) {
      const [pair, ...attributes] = cookie.split(";"), index = pair!.indexOf("=");
      const name = pair!.slice(0, index), value = pair!.slice(index + 1);
      if (!value || attributes.some(a => /max-age=0\b/i.test(a.trim()))) jar.delete(name); else jar.set(name, value);
    }
    return response;
  };
  const session = async (jar: Jar) => (await (await request("/get-session", undefined, jar)).json()) as null | { user: { id: string; twoFactorEnabled: boolean }; session: { id: string } };
  const sessions = (userId: string) => db.sqlite.query<{ n: number }, [string]>("SELECT count(*) AS n FROM session WHERE user_id=?").get(userId)!.n;
  async function signUp(email: string, password = "correct horse battery") {
    const jar: Jar = new Map();
    const response = await request("/sign-up/email", { name: email, email, password }, jar);
    expect(response.status).toBe(200);
    return { jar, user: (await response.json()).user as { id: string; email: string }, password };
  }
  async function emailSignIn(email: string, jar: Jar = new Map(), name?: string) {
    expect((await request("/email-otp/send-verification-otp", { email, type: "sign-in" })).status).toBe(200);
    const response = await request("/sign-in/email-otp", { email, otp: sent.at(-1)!.otp, ...(name ? { name } : {}) }, jar);
    return { response, jar, body: await response.json() };
  }
  /** Enable and confirm TOTP from a signed-in jar; returns the URI and the backup codes. */
  async function enable(jar: Jar, password?: string) {
    const enabled = await request("/two-factor/enable", password ? { password } : {}, jar);
    expect(enabled.status).toBe(200);
    const { totpURI, backupCodes } = await enabled.json() as { totpURI: string; backupCodes: string[] };
    expect((await session(jar))!.user.twoFactorEnabled).toBe(false);
    const code = totpCode(totpURI);
    const confirmed = await request("/two-factor/verify-totp", { code }, jar);
    expect(confirmed.status).toBe(200);
    expect((await session(jar))!.user.twoFactorEnabled).toBe(true);
    return { totpURI, backupCodes, code };
  }
  return { db, auth, sent, alerts, request, session, sessions, signUp, emailSignIn, enable, authSecret };
}

test("password sign-in withholds the session until a TOTP code is verified", async () => {
  const f = fixture();
  try {
    const owner = await f.signUp("totp@example.test");
    const { totpURI, backupCodes } = await f.enable(owner.jar, owner.password);
    expect(backupCodes).toHaveLength(10);
    // Secrets and backup codes are sealed with the auth secret, never stored in the clear.
    const stored = JSON.stringify(f.db.sqlite.query("SELECT * FROM two_factor").all());
    expect(stored).not.toContain(new URL(totpURI).searchParams.get("secret")!);
    for (const code of backupCodes) expect(stored).not.toContain(code);

    const before = f.sessions(owner.user.id), jar: Jar = new Map();
    const first = await f.request("/sign-in/email", { email: owner.user.email, password: owner.password }, jar);
    expect(first.status).toBe(200);
    const challenge = await first.json();
    expect(challenge).toEqual({ twoFactorRedirect: true, twoFactorMethods: ["totp"] });
    expect(JSON.stringify(challenge)).not.toContain("token");
    expect(await f.session(jar)).toBeNull();
    expect(f.sessions(owner.user.id)).toBe(before);
    // The pending challenge is no session for session-guarded endpoints either.
    expect((await f.request("/organization/list", undefined, jar)).status).toBe(401);
    expect((await f.request("/two-factor/verify-totp", { code: wrongCode(totpURI) }, jar)).status).toBe(401);
    expect(await f.session(jar)).toBeNull();
    const verified = await f.request("/two-factor/verify-totp", { code: later(totpURI) }, jar);
    expect(verified.status).toBe(200);
    expect((await f.session(jar))!.user.id).toBe(owner.user.id);
    expect(f.sessions(owner.user.id)).toBe(before + 1);
    // A challenge is single use.
    expect((await f.request("/two-factor/verify-totp", { code: totpCode(totpURI) }, new Map([...jar].filter(([name]) => name.endsWith("two_factor"))))).status).toBe(401);
  } finally { f.db.close(); }
});

test("email-code sign-in requires the second factor and accepts each backup code once", async () => {
  const f = fixture({ email: true });
  try {
    const signUp = await f.emailSignIn("passwordless@example.test", new Map(), "Passwordless");
    expect(signUp.response.status).toBe(200);
    const userId = signUp.body.user.id as string;
    // No password exists: a recent email-code sign-in is the re-authentication.
    const { totpURI, backupCodes } = await f.enable(signUp.jar);
    const before = f.sessions(userId);
    const pending = await f.emailSignIn("passwordless@example.test");
    expect(pending.response.status).toBe(200);
    expect(pending.body).toEqual({ twoFactorRedirect: true, twoFactorMethods: ["totp"] });
    expect(await f.session(pending.jar)).toBeNull();
    expect(f.sessions(userId)).toBe(before);
    expect((await f.request("/two-factor/verify-backup-code", { code: "AAAAA-BBBBB" }, pending.jar)).status).toBe(401);
    const recovered = await f.request("/two-factor/verify-backup-code", { code: backupCodes[0] }, pending.jar);
    expect(recovered.status).toBe(200);
    expect((await f.session(pending.jar))!.user.id).toBe(userId);
    const again = await f.emailSignIn("passwordless@example.test");
    expect((await f.request("/two-factor/verify-backup-code", { code: backupCodes[0] }, again.jar)).status).toBe(401);
    expect((await f.request("/two-factor/verify-totp", { code: later(totpURI) }, again.jar)).status).toBe(200);
  } finally { f.db.close(); }
});

test("new accounts from sign-up, email-code registration and invitations start without a second factor; invitations need a full session", async () => {
  const f = fixture({ email: true });
  try {
    // Email-code registration and password sign-up create a session only for brand-new accounts.
    const registered = await f.emailSignIn("new@example.test", new Map(), "New");
    expect(registered.body.user.twoFactorEnabled).toBe(false);
    expect((await f.session(registered.jar))!.user.id).toBe(registered.body.user.id);
    const owner = await f.emailSignIn("inviter@example.test", new Map(), "Inviter");
    const invitee = await f.emailSignIn("invitee@example.test", new Map(), "Invitee");
    const { totpURI } = await f.enable(invitee.jar);
    const team = f.db.teams(owner.body.user.id)[0]!;
    const invitation = await (await f.request("/organization/invite-member", { organizationId: team.id, email: "invitee@example.test", role: "viewer" }, owner.jar)).json();
    const pending = await f.emailSignIn("invitee@example.test");
    expect(pending.body.twoFactorRedirect).toBe(true);
    expect((await f.request("/organization/accept-invitation", { invitationId: invitation.id }, pending.jar)).status).toBe(401);
    expect(() => f.db.teamRole(invitee.body.user.id, team.id)).toThrow();
    expect((await f.request("/two-factor/verify-totp", { code: later(totpURI) }, pending.jar)).status).toBe(200);
    expect((await f.request("/organization/accept-invitation", { invitationId: invitation.id }, pending.jar)).status).toBe(200);
    expect(f.db.teamRole(invitee.body.user.id, team.id)).toBe("viewer");
    // No social or other sign-in providers are configured.
    expect((await f.request("/sign-in/social", { provider: "github" })).status).toBe(404);
  } finally { f.db.close(); }
});

test("a full session survives refresh, team switching and password change without a new challenge", async () => {
  const f = fixture();
  try {
    const owner = await f.signUp("keep@example.test");
    await f.enable(owner.jar, owner.password);
    const team = f.db.teams(owner.user.id)[0]!;
    expect((await f.request("/organization/set-active", { organizationId: team.id }, owner.jar)).status).toBe(200);
    // Force a sliding refresh, which re-issues the cookie for the same session.
    f.db.sqlite.query("UPDATE session SET updated_at=?, expires_at=? WHERE user_id=?").run(Date.now() - 2 * 86400_000, Date.now() + 86400_000, owner.user.id);
    expect((await f.session(owner.jar))!.user.id).toBe(owner.user.id);
    const changed = await f.request("/change-password", { currentPassword: owner.password, newPassword: "another long password", revokeOtherSessions: true }, owner.jar);
    expect(changed.status).toBe(200);
    expect((await changed.json()).token).toBeString();
    expect((await f.session(owner.jar))!.user.id).toBe(owner.user.id);
  } finally { f.db.close(); }
});

test("a trusted device skips the challenge for 30 days until the factor is disabled or reset", async () => {
  const f = fixture();
  try {
    const owner = await f.signUp("trust@example.test");
    const { totpURI } = await f.enable(owner.jar, owner.password);
    const device: Jar = new Map();
    await f.request("/sign-in/email", { email: owner.user.email, password: owner.password }, device);
    const trusted = await f.request("/two-factor/verify-totp", { code: later(totpURI), trustDevice: true }, device);
    expect(trusted.headers.getSetCookie().find(c => c.includes("trust_device"))).toMatch(/Max-Age=2592000/);
    await f.request("/sign-out", {}, device);
    const skipped = await f.request("/sign-in/email", { email: owner.user.email, password: owner.password }, device);
    expect((await skipped.json()).twoFactorRedirect).toBeUndefined();
    expect((await f.session(device))!.user.id).toBe(owner.user.id);
    // The trust cookie is bound to its account: another user on the same browser is challenged.
    const other = await f.signUp("other@example.test");
    await f.enable(other.jar, other.password);
    await f.request("/sign-out", {}, device);
    expect((await (await f.request("/sign-in/email", { email: other.user.email, password: other.password }, device)).json()).twoFactorRedirect).toBe(true);
    // Operator recovery forgets every trusted device and signs the account out everywhere.
    expect(resetTwoFactor(f.db.sqlite, owner.user.id)).toMatchObject({ wasEnabled: true });
    expect(await f.session(owner.jar)).toBeNull();
    expect(f.db.sqlite.query("SELECT count(*) AS n FROM verification WHERE value=?").get(owner.user.id)).toEqual({ n: 0 });
    const fresh: Jar = new Map();
    await f.request("/sign-in/email", { email: owner.user.email, password: owner.password }, fresh);
    const reenabled = await f.enable(fresh, owner.password);
    await f.request("/sign-out", {}, device);
    const afterReset = await f.request("/sign-in/email", { email: owner.user.email, password: owner.password }, device);
    expect((await afterReset.json()).twoFactorRedirect).toBe(true);
    expect(reenabled.totpURI).not.toBe(totpURI);
  } finally { f.db.close(); }
});

test("changing the factor needs the account password", async () => {
  const f = fixture();
  try {
    const owner = await f.signUp("reauth@example.test");
    expect((await f.request("/two-factor/enable", {}, owner.jar)).status).toBe(400);
    expect((await f.request("/two-factor/enable", { password: "wrong password!!" }, owner.jar)).status).toBe(400);
    await f.enable(owner.jar, owner.password);
    expect((await f.request("/two-factor/generate-backup-codes", {}, owner.jar)).status).toBe(400);
    const regenerated = await f.request("/two-factor/generate-backup-codes", { password: owner.password }, owner.jar);
    expect((await regenerated.json()).backupCodes).toHaveLength(10);
    expect((await f.request("/two-factor/disable", {}, owner.jar)).status).toBe(400);
    expect((await f.request("/two-factor/disable", { password: owner.password }, owner.jar)).status).toBe(200);
    expect((await f.session(owner.jar))!.user.twoFactorEnabled).toBe(false);
    expect(f.db.sqlite.query("SELECT count(*) AS n FROM two_factor").get()).toEqual({ n: 0 });
  } finally { f.db.close(); }
});

test("passwordless accounts change the factor only within 10 minutes of signing in", async () => {
  const f = fixture({ email: true });
  try {
    const passwordless = await f.emailSignIn("nopassword@example.test", new Map(), "No Password");
    const userId = passwordless.body.user.id as string;
    const age = (minutes: number) => f.db.sqlite.query("UPDATE session SET created_at=? WHERE user_id=?").run(Date.now() - minutes * 60_000, userId);
    age(11);
    const stale = await f.request("/two-factor/enable", {}, passwordless.jar);
    expect(stale.status).toBe(403);
    expect((await stale.json()).code).toBe("TWO_FACTOR_REAUTH_REQUIRED");
    age(9);
    const { backupCodes } = await f.enable(passwordless.jar);
    age(11);
    for (const path of ["/two-factor/disable", "/two-factor/generate-backup-codes", "/two-factor/get-totp-uri"])
      expect((await f.request(path, {}, passwordless.jar)).status).toBe(403);
    expect((await f.session(passwordless.jar))!.user.twoFactorEnabled).toBe(true);
    // Signing in again (email code and second factor) re-opens the window.
    const again = await f.emailSignIn("nopassword@example.test");
    await f.request("/two-factor/verify-backup-code", { code: backupCodes[1] }, again.jar);
    expect((await f.request("/two-factor/disable", {}, again.jar)).status).toBe(200);
    expect((await f.session(again.jar))!.user.twoFactorEnabled).toBe(false);
  } finally { f.db.close(); }
});

test("second-factor guesses are rate limited per address and locked per challenge", async () => {
  const f = fixture();
  try {
    const owner = await f.signUp("limits@example.test");
    const { totpURI } = await f.enable(owner.jar, owner.password);
    const ip = randomIp(), jar: Jar = new Map(), wrong = wrongCode(totpURI);
    await f.request("/sign-in/email", { email: owner.user.email, password: owner.password }, jar);
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await f.request("/two-factor/verify-totp", { code: wrong }, jar, ip)).status);
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
    // Five wrong codes spent this challenge even from a fresh address.
    expect((await f.request("/two-factor/verify-totp", { code: later(totpURI) }, jar)).status).toBe(400);
    expect(await f.session(jar)).toBeNull();
  } finally { f.db.close(); }
});

test("existing sessions keep working after the two-factor migration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-2fa-")), path = join(dir, "control.sqlite");
  try {
    const before = fixture({ path });
    const owner = await before.signUp("upgrade@example.test");
    // Roll the database back to the release before this migration.
    before.db.sqlite.exec(`DROP TABLE two_factor; ALTER TABLE user DROP COLUMN two_factor_enabled; DELETE FROM schema_migrations WHERE version IN (${twoFactorVersion},${twoFactorHardeningVersion});`);
    before.db.close();
    const after = fixture({ path, authSecret: before.authSecret });
    try {
      expect(after.db.sqlite.query("SELECT two_factor_enabled FROM user").get()).toEqual({ two_factor_enabled: 0 });
      const current = await after.session(owner.jar);
      expect(current!.user).toMatchObject({ id: owner.user.id, twoFactorEnabled: false });
      await after.enable(owner.jar, owner.password);
    } finally { after.db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("each TOTP time step is accepted once per account, including the step that confirmed enrollment", async () => {
  const f = fixture();
  try {
    const owner = await f.signUp("replay@example.test");
    const { totpURI, code: enrollmentCode } = await f.enable(owner.jar, owner.password);
    const challenge = async () => {
      const jar: Jar = new Map();
      expect((await (await f.request("/sign-in/email", { email: owner.user.email, password: owner.password }, jar)).json()).twoFactorRedirect).toBe(true);
      return jar;
    };
    const verify = async (code: string, jar: Jar) => {
      const response = await f.request("/two-factor/verify-totp", { code }, jar);
      return { status: response.status, code: (await response.json() as { code?: string }).code };
    };
    const first = await challenge();
    // The code that confirmed enrollment cannot also complete a sign-in.
    expect(await verify(enrollmentCode, first)).toEqual({ status: 401, code: "INVALID_CODE" });
    expect(await f.session(first)).toBeNull();
    const next = later(totpURI);
    expect((await verify(next, first)).status).toBe(200);
    // The same code does not pass a second, separate challenge, nor does a code from an earlier step.
    const second = await challenge();
    expect(await verify(next, second)).toEqual({ status: 401, code: "INVALID_CODE" });
    expect((await verify(totpCode(totpURI), second)).status).toBe(401);
    expect(await f.session(second)).toBeNull();
    // Two challenges racing with the same fresh code: exactly one wins.
    setSystemTime(new Date(Date.now() + 90_000));
    const [a, b] = [await challenge(), await challenge()];
    const fresh = totpCode(totpURI);
    const results = await Promise.all([verify(fresh, a), verify(fresh, b)]);
    expect(results.map(result => result.status).sort()).toEqual([200, 401]);
  } finally { setSystemTime(); f.db.close(); }
});

test("repeated lockouts escalate until a code is verified, and the owner is emailed once per lockout", async () => {
  const f = fixture();
  try {
    const owner = await f.signUp("lockout@example.test");
    const { totpURI } = await f.enable(owner.jar, owner.password);
    const lockedFor = () => {
      const row = f.db.sqlite.query<{ until: number | null }, [string]>("SELECT locked_until AS until FROM two_factor WHERE user_id=?").get(owner.user.id)!;
      return row.until === null ? 0 : Math.round((row.until - Date.now()) / 60_000);
    };
    const signIn = async () => {
      const jar: Jar = new Map();
      await f.request("/sign-in/email", { email: owner.user.email, password: owner.password }, jar);
      return jar;
    };
    /** Ten consecutive wrong codes across two challenges, each from a fresh address. */
    async function failTenTimes() {
      for (let challenge = 0; challenge < 2; challenge++) {
        const jar = await signIn();
        for (let i = 0; i < 5; i++) expect((await f.request("/two-factor/verify-totp", { code: wrongCode(totpURI) }, jar)).status).toBe(401);
      }
      const locked = await f.request("/two-factor/verify-totp", { code: totpCode(totpURI) }, await signIn());
      expect(locked.status).toBe(429);
      expect((await locked.json()).code).toBe("ACCOUNT_TEMPORARILY_LOCKED");
    }
    const wait = (minutes: number) => setSystemTime(new Date(Date.now() + minutes * 60_000));
    await failTenTimes();
    expect(lockedFor()).toBe(15);
    expect(f.alerts).toHaveLength(1);
    expect(f.alerts[0]!.email).toBe(owner.user.email);
    expect(JSON.stringify(f.alerts)).not.toContain(totpCode(totpURI));
    // An expired lock does not reset the escalation: the next lockouts last an hour, then a day.
    wait(16);
    await failTenTimes();
    expect(lockedFor()).toBe(60);
    wait(61);
    await failTenTimes();
    expect(lockedFor()).toBe(24 * 60);
    expect(f.alerts).toHaveLength(3);
    wait(24 * 60 + 1);
    await failTenTimes();
    expect(lockedFor()).toBe(24 * 60);
    // Only a verified code resets it.
    wait(24 * 60 + 1);
    const jar = await signIn();
    expect((await f.request("/two-factor/verify-totp", { code: totpCode(totpURI) }, jar)).status).toBe(200);
    await failTenTimes();
    expect(lockedFor()).toBe(15);
    expect(f.alerts).toHaveLength(5);
  } finally { setSystemTime(); f.db.close(); }
});

test("lockouts still apply when no mailer is configured", async () => {
  const f = fixture({ alerts: false });
  try {
    const owner = await f.signUp("nomail@example.test");
    const { totpURI } = await f.enable(owner.jar, owner.password);
    for (let challenge = 0; challenge < 2; challenge++) {
      const jar: Jar = new Map();
      await f.request("/sign-in/email", { email: owner.user.email, password: owner.password }, jar);
      for (let i = 0; i < 5; i++) expect((await f.request("/two-factor/verify-totp", { code: wrongCode(totpURI) }, jar)).status).toBe(401);
    }
    const until = f.db.sqlite.query<{ until: number }, [string]>("SELECT locked_until AS until FROM two_factor WHERE user_id=?").get(owner.user.id)!.until;
    expect(Math.round((until - Date.now()) / 60_000)).toBe(15);
  } finally { f.db.close(); }
});

test("a signed-in session cannot verify codes once two-factor authentication is on", async () => {
  const f = fixture();
  try {
    const owner = await f.signUp("session-verify@example.test");
    const { totpURI, backupCodes } = await f.enable(owner.jar, owner.password);
    for (const [path, code] of [["/two-factor/verify-totp", later(totpURI)], ["/two-factor/verify-totp", wrongCode(totpURI)], ["/two-factor/verify-backup-code", backupCodes[0]!]] as const) {
      const response = await f.request(path, { code }, owner.jar);
      expect(response.status).toBe(403);
      expect((await response.json()).code).toBe("TWO_FACTOR_ALREADY_VERIFIED");
    }
    // Nothing was spent: the backup code and the next TOTP step still sign in.
    const jar: Jar = new Map();
    await f.request("/sign-in/email", { email: owner.user.email, password: owner.password }, jar);
    expect((await f.request("/two-factor/verify-backup-code", { code: backupCodes[0] }, jar)).status).toBe(200);
    const other: Jar = new Map();
    await f.request("/sign-in/email", { email: owner.user.email, password: owner.password }, other);
    expect((await f.request("/two-factor/verify-totp", { code: later(totpURI) }, other)).status).toBe(200);
  } finally { f.db.close(); }
});

test("confirming enrollment signs out the account's other sessions and keeps the current one", async () => {
  const f = fixture();
  try {
    const owner = await f.signUp("others@example.test");
    const laptop: Jar = new Map();
    await f.request("/sign-in/email", { email: owner.user.email, password: owner.password }, laptop);
    expect((await f.session(laptop))!.user.id).toBe(owner.user.id);
    const bystander = await f.signUp("bystander@example.test");
    await f.enable(owner.jar, owner.password);
    expect(await f.session(laptop)).toBeNull();
    expect((await f.session(owner.jar))!.user.twoFactorEnabled).toBe(true);
    expect(f.sessions(owner.user.id)).toBe(1);
    expect((await f.session(bystander.jar))!.user.id).toBe(bystander.user.id);
  } finally { f.db.close(); }
});

test("a trusted device keeps the expiry of its second-factor verification", async () => {
  const f = fixture();
  try {
    const owner = await f.signUp("expiry@example.test");
    const { totpURI } = await f.enable(owner.jar, owner.password);
    const trust = () => f.db.sqlite.query<{ identifier: string; expiresAt: number }, [string]>(
      "SELECT identifier, expires_at AS expiresAt FROM verification WHERE value=? AND identifier LIKE 'trust-device-%'").all(owner.user.id);
    const signIn = (jar: Jar) => f.request("/sign-in/email", { email: owner.user.email, password: owner.password }, jar);
    const device: Jar = new Map();
    await signIn(device);
    expect((await f.request("/two-factor/verify-totp", { code: later(totpURI), trustDevice: true }, device)).status).toBe(200);
    const [original] = trust();
    // Ten days later a trusted sign-in rotates the record but does not extend it.
    setSystemTime(new Date(Date.now() + 10 * 86400_000));
    await f.request("/sign-out", {}, device);
    const skipped = await signIn(device);
    expect((await skipped.json()).twoFactorRedirect).toBeUndefined();
    const rotated = trust();
    expect(rotated).toHaveLength(1);
    expect(rotated[0]!.identifier).not.toBe(original!.identifier);
    expect(rotated[0]!.expiresAt).toBe(original!.expiresAt);
    const maxAge = Number(/Max-Age=(\d+)/i.exec(skipped.headers.getSetCookie().find(c => c.includes("trust_device"))!)![1]);
    expect(Math.abs(maxAge - 20 * 86400)).toBeLessThan(5);
    // Thirty days after the verification the device is challenged again.
    setSystemTime(new Date(original!.expiresAt + 1000));
    await f.request("/sign-out", {}, device);
    expect((await (await signIn(device)).json()).twoFactorRedirect).toBe(true);
  } finally { setSystemTime(); f.db.close(); }
});

test("trusted devices are forgotten after a password change or reset, signing out everywhere, or on request", async () => {
  const f = fixture();
  const mail = fixture({ email: true });
  try {
    /** A browser trusted for the account, proven to skip the challenge; returns a check that it no longer does. */
    async function trustedDevice(fx: typeof f, signIn: (jar: Jar) => Promise<unknown>, totpURI: string) {
      const device: Jar = new Map();
      await signIn(device);
      expect((await fx.request("/two-factor/verify-totp", { code: later(totpURI), trustDevice: true }, device)).status).toBe(200);
      await fx.request("/sign-out", {}, device);
      await signIn(device);
      expect((await fx.session(device))).not.toBeNull();
      await fx.request("/sign-out", {}, device);
      return device;
    }
    const cases: [string, (owner: Awaited<ReturnType<typeof f.signUp>>) => Promise<Response>, string?][] = [
      ["change-password", owner => f.request("/change-password", { currentPassword: owner.password, newPassword: "another long password" }, owner.jar), "another long password"],
      ["revoke-sessions", owner => f.request("/revoke-sessions", {}, owner.jar)],
      ["revoke-other-sessions", owner => f.request("/revoke-other-sessions", {}, owner.jar)],
      ["forget-trusted-devices", owner => f.request("/two-factor/forget-trusted-devices", {}, owner.jar)],
      ["reset-password", async owner => {
        f.db.sqlite.query("INSERT INTO verification(id,identifier,value,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?)")
          .run(crypto.randomUUID(), "reset-password:reset-token-" + owner.user.id, owner.user.id, Date.now() + 600_000, Date.now(), Date.now());
        return f.request("/reset-password", { token: "reset-token-" + owner.user.id, newPassword: "a reset long password" });
      }, "a reset long password"],
    ];
    for (const [name, forget, newPassword] of cases) {
      const owner = await f.signUp(`${name}@example.test`);
      const { totpURI } = await f.enable(owner.jar, owner.password);
      const device = await trustedDevice(f, jar => f.request("/sign-in/email", { email: owner.user.email, password: owner.password }, jar), totpURI);
      const forgotten = await forget(owner);
      expect(forgotten.status).toBe(200);
      if (name === "forget-trusted-devices") expect(await forgotten.json()).toEqual({ forgotten: 1 });
      const again = await f.request("/sign-in/email", { email: owner.user.email, password: newPassword ?? owner.password }, device);
      expect((await again.json()).twoFactorRedirect).toBe(true);
    }
    // The email-code password reset forgets them too (this flow sends more codes than the default daily limit).
    mail.db.sqlite.query("UPDATE email_delivery_settings SET daily_limit=20").run();
    const passwordless = await mail.emailSignIn("reset-otp@example.test", new Map(), "Reset");
    const { totpURI } = await mail.enable(passwordless.jar);
    const device = await trustedDevice(mail, jar => mail.emailSignIn("reset-otp@example.test", jar), totpURI);
    expect((await mail.request("/email-otp/request-password-reset", { email: "reset-otp@example.test" })).status).toBe(200);
    expect(mail.sent.at(-1)!.type).toBe("forget-password");
    expect((await mail.request("/email-otp/reset-password", { email: "reset-otp@example.test", otp: mail.sent.at(-1)!.otp, password: "a brand new password" })).status).toBe(200);
    expect((await mail.emailSignIn("reset-otp@example.test", device)).body.twoFactorRedirect).toBe(true);
  } finally { f.db.close(); mail.db.close(); }
});

test("the two-factor plugin must be registered before the OAuth provider", async () => {
  expect(() => assertTwoFactorPluginOrder([{ id: "oauth-provider" }, { id: "two-factor" }])).toThrow(/before/);
  expect(() => assertTwoFactorPluginOrder([{ id: "organization" }, { id: "oauth-provider" }])).toThrow();
  expect(() => assertTwoFactorPluginOrder([{ id: "organization" }, { id: "two-factor" }, { id: "oauth-provider" }])).not.toThrow();
  const f = fixture();
  try {
    expect(() => assertTwoFactorPluginOrder(f.auth.options.plugins)).not.toThrow();
    // Let Better Auth finish initializing before the database closes.
    expect(await f.session(new Map())).toBeNull();
  } finally { f.db.close(); }
});
