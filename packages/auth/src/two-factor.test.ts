import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlDatabase, resetTwoFactor, twoFactorVersion } from "@evumi/db";
import { createAuth } from "./server";
import type { OtpMessage } from "./email";
import { totpCode } from "../../../tests/test-fixtures/totp";

const origin = "http://localhost:8787";
const randomIp = () => `198.18.${(Math.random() * 256) | 0}.${(Math.random() * 256) | 0}`;
type Jar = Map<string, string>;

function fixture(options: { email?: boolean; path?: string; authSecret?: string } = {}) {
  const db = new ControlDatabase(options.path ?? ":memory:"), sent: OtpMessage[] = [];
  const authSecret = options.authSecret ?? crypto.randomUUID() + crypto.randomUUID();
  const auth = createAuth(db, { appUrl: origin, authSecret, allowSignup: true, sendInvitation: null,
    sendOtp: options.email ? async (message) => { sent.push(message); } : null });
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
    const confirmed = await request("/two-factor/verify-totp", { code: totpCode(totpURI) }, jar);
    expect(confirmed.status).toBe(200);
    expect((await session(jar))!.user.twoFactorEnabled).toBe(true);
    return { totpURI, backupCodes };
  }
  return { db, auth, sent, request, session, sessions, signUp, emailSignIn, enable, authSecret };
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
    expect((await f.request("/two-factor/verify-totp", { code: "000000" === totpCode(totpURI) ? "111111" : "000000" }, jar)).status).toBe(401);
    expect(await f.session(jar)).toBeNull();
    const verified = await f.request("/two-factor/verify-totp", { code: totpCode(totpURI) }, jar);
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
    expect((await f.request("/two-factor/verify-totp", { code: totpCode(totpURI) }, again.jar)).status).toBe(200);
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
    expect((await f.request("/two-factor/verify-totp", { code: totpCode(totpURI) }, pending.jar)).status).toBe(200);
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
    const trusted = await f.request("/two-factor/verify-totp", { code: totpCode(totpURI), trustDevice: true }, device);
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
    const ip = randomIp(), jar: Jar = new Map(), wrong = totpCode(totpURI) === "123456" ? "654321" : "123456";
    await f.request("/sign-in/email", { email: owner.user.email, password: owner.password }, jar);
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await f.request("/two-factor/verify-totp", { code: wrong }, jar, ip)).status);
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
    // Five wrong codes spent this challenge even from a fresh address.
    expect((await f.request("/two-factor/verify-totp", { code: totpCode(totpURI) }, jar)).status).toBe(400);
    expect(await f.session(jar)).toBeNull();
  } finally { f.db.close(); }
});

test("existing sessions keep working after the two-factor migration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-2fa-")), path = join(dir, "control.sqlite");
  try {
    const before = fixture({ path });
    const owner = await before.signUp("upgrade@example.test");
    // Roll the database back to the release before this migration.
    before.db.sqlite.exec(`DROP TABLE two_factor; ALTER TABLE user DROP COLUMN two_factor_enabled; DELETE FROM schema_migrations WHERE version=${twoFactorVersion};`);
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
