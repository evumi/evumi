import { afterAll, expect, test } from "bun:test";
import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { ControlDatabase } from "@evumi/db";
import { oidcConfigFromEnv, type OidcConfig } from "@evumi/shared/oidc";
import { createAuth } from "./server";
import { assertTwoFactorPluginOrder } from "./two-factor";
import { isOidcSingleLinkConstraintError, oidcValidateUserInfo, ssoBreakGlassIdentifier } from "./oidc";
import { totpCode } from "../../../tests/test-fixtures/totp";

const origin = "http://localhost:8787", CLIENT_ID = "evumi-test", CLIENT_SECRET = "s3cret-s3cret-s3cret";
const b64 = (value: object | Buffer) => Buffer.from(value instanceof Buffer ? value : JSON.stringify(value)).toString("base64url");
const key = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...key.publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 });

type Pending = { nonce: string; challenge: string; claims: Record<string, unknown>; sign: typeof key; aud?: unknown; iss?: string };
/** A minimal OpenID provider: discovery, JWKS and a token endpoint that checks PKCE and the client secret. */
function fakeIdp(options: { discovery?: boolean } = {}) {
  const codes = new Map<string, Pending>(), tokenRequests: URLSearchParams[] = [];
  let userinfoCalls = 0, omitIdToken = false;
  let port = 0;
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request): Promise<Response> {
    const url = new URL(request.url), issuer = `http://127.0.0.1:${port}`;
    if (url.pathname === "/.well-known/openid-configuration") return options.discovery === false ? new Response("down", { status: 503 }) : Response.json({ issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token", userinfo_endpoint: issuer + "/userinfo", jwks_uri: issuer + "/jwks", id_token_signing_alg_values_supported: ["RS256"], code_challenge_methods_supported: ["S256"] });
    if (url.pathname === "/jwks") return Response.json({ keys: [jwk] });
    if (url.pathname === "/userinfo") { userinfoCalls++; return Response.json({ sub: "x", email: "userinfo@corp.test", email_verified: true }); }
    if (url.pathname === "/token") {
      const body = new URLSearchParams(await request.text()), basic = request.headers.get("authorization");
      tokenRequests.push(body);
      const secretOk = basic ? Buffer.from(basic.slice(6), "base64").toString().split(":").pop() === CLIENT_SECRET : body.get("client_secret") === CLIENT_SECRET;
      const pending = codes.get(body.get("code") ?? "");
      if (!secretOk || !pending || body.get("redirect_uri") !== origin + "/api/auth/callback/oidc") return Response.json({ error: "invalid_grant" }, { status: 400 });
      codes.delete(body.get("code")!);
      if (createHash("sha256").update(body.get("code_verifier") ?? "").digest("base64url") !== pending.challenge) return Response.json({ error: "invalid_grant", error_description: "PKCE" }, { status: 400 });
      const now = Math.floor(Date.now() / 1000);
      const header = b64({ alg: "RS256", kid: "k1", typ: "JWT" }), payload = b64({ iss: pending.iss ?? issuer, aud: pending.aud ?? CLIENT_ID, iat: now, exp: now + 300, nonce: pending.nonce, ...pending.claims });
      const signature = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(pending.sign.privateKey).toString("base64url");
      return Response.json({ access_token: "idp-access-token", refresh_token: "idp-refresh-token", token_type: "Bearer", expires_in: 3600, ...(omitIdToken ? {} : { id_token: `${header}.${payload}.${signature}` }) });
    }
    return new Response("not found", { status: 404 });
  } });
  port = server.port!;
  const issuer = `http://127.0.0.1:${port}`;
  return { issuer, tokenRequests, userinfoCalls: () => userinfoCalls, omitIdToken: () => { omitIdToken = true; },
    /** What the browser gets from the provider after authenticating: a code bound to the login's nonce and challenge. */
    issue(authorizationUrl: string, claims: Record<string, unknown>, extra: Partial<Pending> = {}) {
      const url = new URL(authorizationUrl), code = randomBytes(8).toString("hex");
      expect(url.origin + url.pathname).toBe(issuer + "/authorize");
      codes.set(code, { nonce: url.searchParams.get("nonce")!, challenge: url.searchParams.get("code_challenge")!, claims, sign: key, ...extra });
      return code;
    },
    stop: () => server.stop(true) };
}

const idp = fakeIdp();
afterAll(() => idp.stop());
const baseConfig = (extra: Partial<OidcConfig> = {}): OidcConfig => ({ issuer: idp.issuer, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, name: "Corp SSO", scopes: ["openid", "email", "profile"], allowedDomains: [], allowSignup: true, only: false, assumeEmailVerified: false, ...extra });

type Jar = Map<string, string>;
function fixture(config: Partial<OidcConfig> | null = {}, options: { allowSignup?: boolean; db?: ControlDatabase; email?: boolean } = {}) {
  const db = options.db ?? new ControlDatabase(":memory:");
  const auth = createAuth(db, { appUrl: origin, authSecret: crypto.randomUUID() + crypto.randomUUID(), allowSignup: options.allowSignup ?? true, sendOtp: options.email ? async () => {} : null, sendInvitation: null, sendTwoFactorLockout: null,
    oidc: config === null ? null : baseConfig(config), oidcDiscovery: { attempts: 1, attemptTimeoutMs: 3000, retryDelayMs: 0 } });
  const request = async (path: string, body?: unknown, jar: Jar = new Map(), method = body ? "POST" : "GET", headers: Record<string, string> = {}) => {
    const response = await auth.handler(new Request(origin + "/api/auth" + path, { method, redirect: "manual",
      headers: { origin, "content-type": "application/json", ...headers, "x-evumi-client-ip": `198.18.${(Math.random() * 256) | 0}.${(Math.random() * 256) | 0}`, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") },
      ...(body ? { body: JSON.stringify(body) } : {}) }));
    for (const cookie of response.headers.getSetCookie()) {
      const [pair, ...attributes] = cookie.split(";"), index = pair!.indexOf("="), name = pair!.slice(0, index), value = pair!.slice(index + 1);
      if (!value || attributes.some(a => /max-age=0\b/i.test(a.trim()))) jar.delete(name); else jar.set(name, value);
    }
    return response;
  };
  const session = async (jar: Jar) => (await (await request("/get-session", undefined, jar)).json()) as null | { user: { id: string; email: string; emailVerified: boolean; image: string | null; twoFactorEnabled: boolean } };
  /** Starts the sign-in the way the login page does and returns the provider's authorization URL. */
  async function begin(jar: Jar, extra: Record<string, unknown> = {}) {
    const response = await request("/sign-in/social", { provider: "oidc", callbackURL: "/sites", errorCallbackURL: "/login", newUserCallbackURL: "/sites", ...extra }, jar);
    expect(response.status).toBe(200);
    const body = await response.json() as { url: string; redirect: boolean };
    expect(body.redirect).toBe(true);
    return body.url;
  }
  // The browser follows the provider's redirect as a top-level navigation.
  const callback = (jar: Jar, code: string, state: string) => request(`/callback/oidc?code=${code}&state=${encodeURIComponent(state)}`, undefined, jar, "GET", { "sec-fetch-mode": "navigate" });
  /** A whole sign-in; claims are what the provider asserts. */
  async function signIn(claims: Record<string, unknown>, jar: Jar = new Map(), extra: Partial<Pending> = {}, begins: Record<string, unknown> = {}) {
    const url = await begin(jar, begins);
    const response = await callback(jar, idp.issue(url, claims, extra), new URL(url).searchParams.get("state")!);
    return { response, jar, location: response.headers.get("location") ?? "", url };
  }
  const users = (email: string) => db.sqlite.query<{ id: string; email_verified: number; image: string | null }, [string]>("SELECT id,email_verified,image FROM user WHERE email=?").all(email);
  /** An account that proved its address, as an email-code sign-in does. */
  async function existing(email: string, password = "correct horse battery") {
    const jar: Jar = new Map();
    const signUp = await request("/sign-up/email", { name: "Existing", email, password }, jar);
    expect(signUp.status).toBe(200);
    const userId = (await signUp.json()).user.id as string;
    db.sqlite.query("UPDATE user SET email_verified=1 WHERE id=?").run(userId);
    return { jar, userId, password };
  }
  return { db, auth, request, session, begin, callback, signIn, users, existing };
}
const sub = (n: string) => ({ sub: n, name: "Ada Lovelace", picture: "https://idp.test/ada.png" });

test("the authorization request carries PKCE, state, a nonce and the APP_URL redirect URI", async () => {
  const f = fixture();
  try {
    const url = new URL(await f.begin(new Map()));
    expect(url.origin).toBe(idp.issuer);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ response_type: "code", client_id: CLIENT_ID, redirect_uri: origin + "/api/auth/callback/oidc", code_challenge_method: "S256", scope: "openid email profile" });
    for (const name of ["state", "nonce", "code_challenge"]) expect(url.searchParams.get(name)!.length).toBeGreaterThanOrEqual(20);
    expect(await f.auth.sso.ready()).toBe(true);
  } finally { f.db.close(); }
});

test("a first sign-in creates a passwordless account that keeps no provider token", async () => {
  const f = fixture();
  try {
    const result = await f.signIn({ ...sub("u-1"), email: "ada@corp.test", email_verified: true });
    expect(result.response.status).toBe(302);
    expect(result.location).toBe("/sites");
    const me = await f.session(result.jar);
    expect(me!.user).toMatchObject({ email: "ada@corp.test", emailVerified: true, twoFactorEnabled: false });
    // The IdP picture is not used: avatars are Evumi's own.
    expect(me!.user.image).toBeNull();
    // A workspace exists, as for every new account.
    expect(f.db.teams(me!.user.id).length).toBe(1);
    const accounts = f.db.sqlite.query<Record<string, unknown>, []>("SELECT * FROM account").all();
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({ provider_id: "oidc", account_id: `${idp.issuer}|u-1`, password: null, access_token: null, refresh_token: null, id_token: null, access_token_expires_at: null });
    expect(JSON.stringify(f.db.sqlite.query("SELECT * FROM account").all())).not.toContain("idp-");
    // The token exchange used the server-side verifier and the configured client authentication.
    expect(idp.tokenRequests.at(-1)!.get("code_verifier")!.length).toBeGreaterThanOrEqual(43);
    // Signing in again reuses the account and still stores nothing.
    const again = await f.signIn({ ...sub("u-1"), email: "ada@corp.test", email_verified: true });
    expect((await f.session(again.jar))!.user.id).toBe((await f.session(result.jar))!.user.id);
    expect(f.db.sqlite.query("SELECT count(*) AS n FROM user").get()).toEqual({ n: 1 });
    expect(f.db.sqlite.query("SELECT access_token, id_token FROM account").get()).toEqual({ access_token: null, id_token: null });
  } finally { f.db.close(); }
});

test("an existing verified account is linked by email only when the provider verified it", async () => {
  const f = fixture();
  try {
    const owner = await f.existing("grace@corp.test");
    const refused = await f.signIn({ ...sub("u-2"), email: "grace@corp.test", email_verified: false });
    expect(new URL(refused.location, origin).searchParams.get("error")).toBe("account_not_linked");
    expect(await f.session(refused.jar)).toBeNull();
    expect(f.db.sqlite.query("SELECT count(*) AS n FROM account WHERE provider_id='oidc'").get()).toEqual({ n: 0 });
    // A claim that is absent is not a verification, unless the operator opted in explicitly.
    const absent = await f.signIn({ ...sub("u-2"), email: "grace@corp.test" });
    expect(new URL(absent.location, origin).searchParams.get("error")).toBe("account_not_linked");
    // A new address with an unverified claim is not registered either.
    const fresh = await f.signIn({ ...sub("u-2b"), email: "fresh@corp.test", email_verified: false });
    expect(new URL(fresh.location, origin).searchParams.get("error")).toBe("sso_email_not_verified");
    expect(f.users("fresh@corp.test")).toHaveLength(0);
    const linked = await f.signIn({ ...sub("u-2"), email: "Grace@Corp.test", email_verified: true });
    expect(linked.location).toBe("/sites");
    expect((await f.session(linked.jar))!.user.id).toBe(owner.userId);
    expect(f.db.sqlite.query("SELECT count(*) AS n FROM user").get()).toEqual({ n: 1 });
    // The password still works: linking added a method.
    expect((await f.request("/sign-in/email", { email: "grace@corp.test", password: owner.password })).status).toBe(200);
  } finally { f.db.close(); }
});

test("an existing account whose own address was never verified is not linked", async () => {
  const f = fixture();
  try {
    const signUp = await f.request("/sign-up/email", { name: "Squatter", email: "victim@corp.test", password: "correct horse battery" });
    expect(signUp.status).toBe(200);
    const result = await f.signIn({ ...sub("u-9"), email: "victim@corp.test", email_verified: true });
    expect(new URL(result.location, origin).searchParams.get("error")).toBe("account_not_linked");
    expect(await f.session(result.jar)).toBeNull();
  } finally { f.db.close(); }
});

test("OIDC_ASSUME_EMAIL_VERIFIED accepts a missing claim but never an explicit false", async () => {
  const f = fixture({ assumeEmailVerified: true });
  try {
    const accepted = await f.signIn({ ...sub("u-3"), email: "missing@corp.test" });
    expect((await f.session(accepted.jar))!.user.emailVerified).toBe(true);
    for (const claim of [false, "false"]) {
      const refused = await f.signIn({ ...sub("u-4"), email: "false@corp.test", email_verified: claim });
      expect(new URL(refused.location, origin).searchParams.get("error")).toBe("sso_email_not_verified");
    }
    expect(f.users("false@corp.test")).toHaveLength(0);
    // Providers that send the claim as a string are understood.
    expect((await f.session((await f.signIn({ ...sub("u-5"), email: "string@corp.test", email_verified: "true" })).jar))!.user.email).toBe("string@corp.test");
  } finally { f.db.close(); }
});

test("the domain allowlist applies to sign-up, linking and every later sign-in", async () => {
  const f = fixture({ allowedDomains: ["corp.test"] });
  try {
    const refused = await f.signIn({ ...sub("d-1"), email: "mallory@other.test", email_verified: true });
    expect(new URL(refused.location, origin).searchParams.get("error")).toBe("sso_domain_not_allowed");
    expect(f.users("mallory@other.test")).toHaveLength(0);
    // A subdomain or a lookalike is not the listed domain.
    for (const email of ["x@sub.corp.test", "x@corp.test.evil.test", "corp.test@evil.test"]) {
      const result = await f.signIn({ ...sub("d-2"), email, email_verified: true });
      expect(new URL(result.location, origin).searchParams.get("error")).toBe("sso_domain_not_allowed");
    }
    expect((await f.session((await f.signIn({ ...sub("d-3"), email: "ok@CORP.test", email_verified: true })).jar))!.user.email).toBe("ok@corp.test");
  } finally { f.db.close(); }
  // Narrowing the list later also locks out accounts that were allowed before.
  const g = fixture({ allowedDomains: ["corp.test"] });
  try {
    await g.signIn({ ...sub("d-4"), email: "late@corp.test", email_verified: true });
    const narrowed = fixture({ allowedDomains: ["other.test"] }, { db: g.db });
    const result = await narrowed.signIn({ ...sub("d-4"), email: "late@corp.test", email_verified: true });
    expect(new URL(result.location, origin).searchParams.get("error")).toBe("sso_domain_not_allowed");
    expect(await narrowed.session(result.jar)).toBeNull();
  } finally { g.db.close(); }
});

test("registration is refused unless enabled or the address has a pending invitation", async () => {
  const f = fixture({ allowSignup: false }, { allowSignup: false });
  try {
    const refused = await f.signIn({ ...sub("s-1"), email: "new@corp.test", email_verified: true });
    expect(new URL(refused.location, origin).searchParams.get("error")).toBe("sso_signup_disabled");
    expect(f.users("new@corp.test")).toHaveLength(0);
    // An existing account may still sign in.
    f.db.sqlite.query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES ('member','Member','member@corp.test',1,NULL,0,0)").run();
    const owner = { userId: "member" };
    expect((await f.session((await f.signIn({ ...sub("s-2"), email: "member@corp.test", email_verified: true })).jar))!.user.id).toBe(owner.userId);
    // An invited address may create its account through SSO and then accept the invitation.
    f.db.sqlite.query("INSERT INTO teams(id,name,created_at) VALUES ('t1','Team',0)").run();
    f.db.sqlite.query("INSERT INTO organization_invitations(id,team_id,email,role,status,inviter_id,expires_at,created_at) VALUES ('inv1','t1','Invited@corp.test','viewer','pending',?,?,0)").run(owner.userId, Date.now() + 86_400_000);
    const invited = await f.signIn({ ...sub("s-3"), email: "invited@corp.test", email_verified: true });
    expect((await f.session(invited.jar))!.user.email).toBe("invited@corp.test");
    // An expired invitation is not a reason.
    f.db.sqlite.query("INSERT INTO organization_invitations(id,team_id,email,role,status,inviter_id,expires_at,created_at) VALUES ('inv2','t1','late@corp.test','viewer','pending',?,1,0)").run(owner.userId);
    expect(new URL((await f.signIn({ ...sub("s-4"), email: "late@corp.test", email_verified: true })).location, origin).searchParams.get("error")).toBe("sso_signup_disabled");
  } finally { f.db.close(); }
});

test("the identity provider's own errors and cancellations return to the sign-in page", async () => {
  const f = fixture();
  try {
    const jar: Jar = new Map(), url = await f.begin(jar), state = new URL(url).searchParams.get("state")!;
    const denied = await f.request(`/callback/oidc?error=access_denied&state=${encodeURIComponent(state)}`, undefined, jar);
    expect(denied.headers.get("location")).toBe("/login?error=access_denied");
  } finally { f.db.close(); }
});

test("a forged state, a replayed login and a different browser are refused", async () => {
  const f = fixture();
  try {
    const jar: Jar = new Map(), url = await f.begin(jar), state = new URL(url).searchParams.get("state")!;
    const code = idp.issue(url, { ...sub("st-1"), email: "state@corp.test", email_verified: true });
    const forged = await f.callback(new Map(jar), code, state.slice(0, -2) + "xx");
    expect(new URL(forged.headers.get("location")!, origin).searchParams.get("error")).toMatch(/state|invalid/);
    // The same state without the browser that started the login (login CSRF).
    const stranger = await f.callback(new Map(), code, state);
    expect(new URL(stranger.headers.get("location")!, origin).searchParams.get("error")).toMatch(/state|invalid/);
    expect(f.users("state@corp.test")).toHaveLength(0);
    // The real browser still completes; the state is single use.
    const done = await f.callback(jar, code, state);
    expect(done.headers.get("location")).toBe("/sites");
    const replay = await f.callback(jar, idp.issue(url, { ...sub("st-1"), email: "state@corp.test", email_verified: true }), state);
    expect(new URL(replay.headers.get("location")!, origin).searchParams.get("error")).toBeTruthy();
  } finally { f.db.close(); }
});

test("ID tokens with a wrong nonce, issuer, audience, signature, authorized party or none are refused", async () => {
  const f = fixture();
  try {
    const claims = { ...sub("v-1"), email: "tokens@corp.test", email_verified: true };
    const cases: [string, Partial<Pending>][] = [
      ["nonce", { nonce: "someone-elses-nonce" }], ["issuer", { iss: "https://evil.test" }], ["audience", { aud: "another-client" }],
      ["signature", { sign: otherKey }], ["multiple audiences without azp", { aud: [CLIENT_ID, "other"] }], ["azp", { claims: { ...claims, azp: "other" } }],
    ];
    for (const [name, extra] of cases) {
      const result = await f.signIn(claims, new Map(), extra);
      expect(new URL(result.location, origin).searchParams.get("error"), name).toBeTruthy();
      expect(await f.session(result.jar), name).toBeNull();
    }
    // A matching token with the right azp passes, so the cases above failed for their own reason.
    expect((await f.session((await f.signIn({ ...claims, azp: CLIENT_ID }, new Map(), { aud: [CLIENT_ID, "other"] })).jar))!.user.email).toBe("tokens@corp.test");
    expect(f.users("tokens@corp.test")).toHaveLength(1);
  } finally { f.db.close(); }
});

test("a token response without an ID token is never completed through the userinfo endpoint", async () => {
  const separate = fakeIdp();
  const db = new ControlDatabase(":memory:");
  const auth = createAuth(db, { appUrl: origin, authSecret: "y".repeat(64), allowSignup: true, sendOtp: null, sendInvitation: null, sendTwoFactorLockout: null, oidc: { ...baseConfig(), issuer: separate.issuer } });
  try {
    separate.omitIdToken();
    const jar: Jar = new Map();
    const post = (path: string, body?: unknown) => auth.handler(new Request(origin + "/api/auth" + path, { method: body ? "POST" : "GET", redirect: "manual", headers: { origin, "content-type": "application/json", "x-evumi-client-ip": "198.18.0.2", cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") }, ...(body ? { body: JSON.stringify(body) } : {}) }));
    const started = await post("/sign-in/social", { provider: "oidc", callbackURL: "/sites", errorCallbackURL: "/login" });
    for (const cookie of started.headers.getSetCookie()) { const [pair] = cookie.split(";"), i = pair!.indexOf("="); jar.set(pair!.slice(0, i), pair!.slice(i + 1)); }
    const url = (await started.json()).url as string;
    const response = await post(`/callback/oidc?code=${separate.issue(url, { sub: "n", email: "noid@corp.test", email_verified: true })}&state=${encodeURIComponent(new URL(url).searchParams.get("state")!)}`);
    expect(new URL(response.headers.get("location")!, origin).searchParams.get("error")).toBe("unable_to_get_user_info");
    expect(separate.userinfoCalls()).toBe(0);
    expect(db.sqlite.query("SELECT count(*) AS n FROM user").get()).toEqual({ n: 0 });
  } finally { db.close(); separate.stop(); }
});

test("a client-submitted ID token cannot be exchanged for a session", async () => {
  const f = fixture();
  try {
    const response = await f.request("/sign-in/social", { provider: "oidc", idToken: { token: "a.b.c" } });
    expect(response.status).toBe(400);
  } finally { f.db.close(); }
});

test("the second factor still challenges an OIDC sign-in and the session starts only after the code", async () => {
  const f = fixture();
  try {
    const owner = await f.existing("secure@corp.test");
    const signed = await f.request("/sign-in/email", { email: "secure@corp.test", password: owner.password }, owner.jar);
    expect(signed.status).toBe(200);
    const enabled = await (await f.request("/two-factor/enable", { password: owner.password }, owner.jar)).json() as { totpURI: string };
    expect((await f.request("/two-factor/verify-totp", { code: totpCode(enabled.totpURI) }, owner.jar)).status).toBe(200);
    const before = f.db.sqlite.query("SELECT count(*) AS n FROM session").get();
    const jar: Jar = new Map();
    const result = await f.signIn({ ...sub("tf-1"), email: "secure@corp.test", email_verified: true }, jar);
    // The browser is sent to the sign-in page, not shown JSON, and holds no session.
    expect(result.response.status).toBe(302);
    expect(result.location).toBe(new URL("/login?sso=two-factor", origin).href);
    expect([...jar.keys()].some(name => name.endsWith("session_token"))).toBe(false);
    expect([...jar.keys()].some(name => name.endsWith("two_factor"))).toBe(true);
    expect(await f.session(jar)).toBeNull();
    expect(f.db.sqlite.query("SELECT count(*) AS n FROM session").get()).toEqual(before);
    expect((await f.request("/two-factor/verify-totp", { code: "000000" }, jar)).status).toBe(401);
    const verified = await f.request("/two-factor/verify-totp", { code: totpCode(enabled.totpURI, Date.now() + 30_000) }, jar);
    expect(verified.status).toBe(200);
    expect((await f.session(jar))!.user.id).toBe(owner.userId);
  } finally { f.db.close(); }
});

test("an account created by SSO has no password, so changing its second factor needs a recent sign-in", async () => {
  const f = fixture();
  try {
    const { jar } = await f.signIn({ ...sub("pw-1"), email: "nopass@corp.test", email_verified: true });
    // A fresh session is the re-authentication, exactly as for an email-code account.
    const enabled = await f.request("/two-factor/enable", {}, jar);
    expect(enabled.status).toBe(200);
    const { totpURI } = await enabled.json() as { totpURI: string };
    expect((await f.request("/two-factor/verify-totp", { code: totpCode(totpURI) }, jar)).status).toBe(200);
    // An old session is not.
    f.db.sqlite.query("UPDATE session SET created_at=?").run(Date.now() - 11 * 60_000);
    const stale = await f.request("/two-factor/generate-backup-codes", {}, jar);
    expect(stale.status).toBe(403);
    expect((await stale.json()).code).toBe("TWO_FACTOR_REAUTH_REQUIRED");
  } finally { f.db.close(); }
});

function oauthClient(f: ReturnType<typeof fixture>) {
  return (async () => {
    const registered = await (await f.request("/oauth2/register", { client_name: "QA", redirect_uris: ["http://127.0.0.1:54321/callback"], application_type: "native", token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] })).json() as { client_id: string };
    const params = new URLSearchParams({ response_type: "code", client_id: registered.client_id, redirect_uri: "http://127.0.0.1:54321/callback", scope: "analytics:read offline_access", state: "s", code_challenge: createHash("sha256").update("v".repeat(64)).digest("base64url"), code_challenge_method: "S256", resource: origin + "/api/mcp" });
    const login = await f.request("/oauth2/authorize?" + params);
    expect(new URL(login.headers.get("location")!, origin).pathname).toBe("/login");
    return new URL(login.headers.get("location")!, origin).search.slice(1);
  })();
}

test("MCP and SDK authorization resumes after an OIDC sign-in, and after the second factor", async () => {
  const f = fixture();
  try {
    const signed = await oauthClient(f);
    const done = await f.signIn({ ...sub("o-1"), email: "mcp@corp.test", email_verified: true }, new Map(), {}, { oauth_query: signed });
    expect(done.location).toContain("/oauth/consent?");
    const owner = await f.existing("mcp2fa@corp.test");
    await f.request("/sign-in/email", { email: "mcp2fa@corp.test", password: owner.password }, owner.jar);
    const enabled = await (await f.request("/two-factor/enable", { password: owner.password }, owner.jar)).json() as { totpURI: string };
    await f.request("/two-factor/verify-totp", { code: totpCode(enabled.totpURI) }, owner.jar);
    const second = await oauthClient(f);
    const challenged = await f.signIn({ ...sub("o-2"), email: "mcp2fa@corp.test", email_verified: true }, new Map(), {}, { oauth_query: second });
    expect(challenged.location).toBe(new URL("/login?sso=two-factor", origin).href);
    expect(await f.session(challenged.jar)).toBeNull();
    // The sign-in page restores the signed query, so the code verification resumes the authorization.
    const resumed = await (await f.request("/two-factor/verify-totp", { code: totpCode(enabled.totpURI, Date.now() + 30_000), oauth_query: second }, challenged.jar)).json() as { redirect?: boolean; url?: string };
    expect(resumed.redirect).toBe(true);
    expect(resumed.url).toContain("/oauth/consent?");
  } finally { f.db.close(); }
}, 20000);

test("OIDC_ONLY refuses password, email-code and registration endpoints, with a time-boxed break-glass", async () => {
  const setup = fixture({});
  const owner = await setup.existing("admin@corp.test");
  const f = fixture({ only: true }, { db: setup.db, email: true });
  try {
    for (const [path, body] of [["/sign-in/email", { email: "admin@corp.test", password: owner.password }], ["/sign-up/email", { name: "N", email: "n@corp.test", password: "correct horse battery" }],
      ["/email-otp/send-verification-otp", { email: "admin@corp.test", type: "sign-in" }], ["/sign-in/email-otp", { email: "admin@corp.test", otp: "123456" }],
      ["/email-otp/request-password-reset", { email: "admin@corp.test" }], ["/forget-password/email-otp", { email: "admin@corp.test" }], ["/request-password-reset", { email: "admin@corp.test" }]] as const) {
      const response = await f.request(path, body);
      expect(response.status, path).toBe(403);
      expect((await response.json()).code, path).toBe("SSO_ONLY");
    }
    expect(f.users("n@corp.test")).toHaveLength(0);
    // SSO itself, and sessions that already exist, are unaffected.
    expect((await f.session((await f.signIn({ ...sub("only-1"), email: "admin@corp.test", email_verified: true })).jar))!.user.id).toBe(owner.userId);
    // Break-glass: a short window for one address, written by `bun scripts/admin.ts sso-break-glass`.
    const insert = (expires: number) => f.db.sqlite.query("INSERT INTO verification(id,identifier,value,expires_at,created_at,updated_at) VALUES (?,?,?,?,0,0)").run(crypto.randomUUID(), ssoBreakGlassIdentifier("Admin@corp.test"), owner.userId, expires);
    insert(Date.now() - 1000);
    expect((await f.request("/sign-in/email", { email: "admin@corp.test", password: owner.password })).status).toBe(403);
    insert(Date.now() + 60_000);
    expect((await f.request("/sign-in/email", { email: "admin@corp.test", password: owner.password })).status).toBe(200);
    expect((await f.request("/sign-in/email", { email: "someone@corp.test", password: owner.password })).status).toBe(403);
  } finally { f.db.close(); }
});

test("without OIDC configured nothing changes: no provider, password sign-in works", async () => {
  const f = fixture(null);
  try {
    expect(await f.auth.sso.ready()).toBe(false);
    expect((await f.request("/sign-in/social", { provider: "oidc", callbackURL: "/" })).status).toBeGreaterThanOrEqual(400);
    await f.existing("plain@corp.test");
    expect((await f.request("/sign-in/email", { email: "plain@corp.test", password: "correct horse battery" })).status).toBe(200);
  } finally { f.db.close(); }
});

test("an unreachable provider leaves the rest of sign-in working and is reported as not ready", async () => {
  const down = fakeIdp({ discovery: false });
  const db = new ControlDatabase(":memory:");
  try {
    const auth = createAuth(db, { appUrl: origin, authSecret: "z".repeat(64), allowSignup: true, sendOtp: null, sendInvitation: null, sendTwoFactorLockout: null,
      oidc: { ...baseConfig(), issuer: down.issuer }, oidcDiscovery: { attempts: 2, attemptTimeoutMs: 1000, retryDelayMs: 0 } });
    expect(auth.sso.config?.issuer).toBe(down.issuer);
    expect(await auth.sso.ready()).toBe(false);
    const response = await auth.handler(new Request(origin + "/api/auth/sign-up/email", { method: "POST", headers: { origin, "content-type": "application/json", "x-evumi-client-ip": "198.18.0.3" }, body: JSON.stringify({ name: "A", email: "a@corp.test", password: "correct horse battery" }) }));
    expect(response.status).toBe(200);
  } finally { db.close(); down.stop(); }
});

test("the OIDC plugin must come after the two-factor plugin", () => {
  expect(() => assertTwoFactorPluginOrder([{ id: "generic-oauth" }, { id: "two-factor" }])).toThrow(/OpenID Connect/);
  expect(() => assertTwoFactorPluginOrder([{ id: "two-factor" }, { id: "generic-oauth" }, { id: "oauth-provider" }])).not.toThrow();
});

test("configuration is validated together and fails startup with every problem named", () => {
  const ok = { OIDC_ISSUER: "https://id.corp.test/realms/main/", OIDC_CLIENT_ID: "id", OIDC_CLIENT_SECRET: "secret" };
  expect(oidcConfigFromEnv({})).toBeNull();
  expect(oidcConfigFromEnv({ OIDC_ISSUER: "  " })).toBeNull();
  expect(oidcConfigFromEnv({ ...ok })).toEqual({ issuer: "https://id.corp.test/realms/main", clientId: "id", clientSecret: "secret", name: "SSO", scopes: ["openid", "email", "profile"], allowedDomains: [], allowSignup: false, only: false, assumeEmailVerified: false });
  expect(oidcConfigFromEnv({ ...ok, ALLOW_SIGNUP: "true" })!.allowSignup).toBe(true);
  expect(oidcConfigFromEnv({ ...ok, ALLOW_SIGNUP: "true", OIDC_ALLOW_SIGNUP: "false" })!.allowSignup).toBe(false);
  expect(oidcConfigFromEnv({ ...ok, OIDC_ALLOWED_DOMAINS: "Corp.test, @other.test corp.test", OIDC_NAME: "Okta", OIDC_ONLY: "true", OIDC_SCOPES: "openid,email" })).toMatchObject({ allowedDomains: ["corp.test", "other.test"], name: "Okta", only: true, scopes: ["openid", "email"] });
  expect(oidcConfigFromEnv({ ...ok, OIDC_ISSUER: "http://localhost:8080/realms/x" })!.issuer).toBe("http://localhost:8080/realms/x");
  const message = (env: Record<string, string>) => { try { oidcConfigFromEnv(env); return ""; } catch (error) { return (error as Error).message; } };
  // Partial configuration, including OIDC_ONLY alone (which would lock everyone out).
  expect(message({ OIDC_ONLY: "true" })).toMatch(/OIDC_ISSUER is required[\s\S]*OIDC_CLIENT_ID is required[\s\S]*OIDC_CLIENT_SECRET is required/);
  expect(message({ OIDC_CLIENT_ID: "id" })).toContain("OIDC_ISSUER is required");
  expect(message({ ...ok, OIDC_CLIENT_SECRET: "" })).toContain("OIDC_CLIENT_SECRET is required");
  expect(message({ ...ok, OIDC_ISSUER: "http://id.corp.test" })).toContain("https");
  expect(message({ ...ok, OIDC_ISSUER: "not a url" })).toContain("not a valid URL");
  expect(message({ ...ok, OIDC_ISSUER: "https://u:p@id.corp.test" })).toContain("credentials");
  expect(message({ ...ok, OIDC_SCOPES: "email profile" })).toContain('"openid"');
  expect(message({ ...ok, OIDC_ALLOWED_DOMAINS: "corp" })).toContain("OIDC_ALLOWED_DOMAINS");
  expect(message({ ...ok, OIDC_ONLY: "yes", OIDC_ASSUME_EMAIL_VERIFIED: "1" })).toMatch(/OIDC_ONLY must be[\s\S]*OIDC_ASSUME_EMAIL_VERIFIED must be/);
  expect(message({ ...ok, OIDC_NAME: "x".repeat(41) })).toContain("OIDC_NAME");
  // The secret never appears in an error.
  expect(message({ OIDC_CLIENT_SECRET: "super-secret-value" })).not.toContain("super-secret-value");
});

test("an account already linked to OIDC refuses implicit linking from a new sub or a new issuer", async () => {
  const f = fixture();
  const secondIdp = fakeIdp();
  try {
    // Original user signs in via OIDC (sub = orig-sub).
    const first = await f.signIn({ ...sub("orig-sub"), email: "ceo@corp.test", email_verified: true });
    expect(first.location).toBe("/sites");
    const origUserId = (await f.session(first.jar))!.user.id;

    // Case 1: Same issuer recycles the email with a different sub.
    const recycled = await f.signIn({ ...sub("new-sub"), email: "ceo@corp.test", email_verified: true });
    expect(new URL(recycled.location, origin).searchParams.get("error")).toBe("account_not_linked");
    expect(await f.session(recycled.jar)).toBeNull();

    // Case 2: Operator switches OIDC_ISSUER to a different IdP with the same email and sub.
    const auth2 = createAuth(f.db, {
      appUrl: origin,
      authSecret: "b".repeat(64),
      allowSignup: true,
      sendOtp: null,
      sendInvitation: null,
      sendTwoFactorLockout: null,
      oidc: baseConfig({ issuer: secondIdp.issuer }),
      oidcDiscovery: { attempts: 1, attemptTimeoutMs: 3000, retryDelayMs: 0 },
    });
    const jar2: Jar = new Map();
    const post2 = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const response = await auth2.handler(new Request(origin + "/api/auth" + path, {
        method: body ? "POST" : "GET",
        redirect: "manual",
        headers: { origin, "content-type": "application/json", ...headers, "x-evumi-client-ip": "198.18.0.99", cookie: [...jar2].map(([k, v]) => `${k}=${v}`).join("; ") },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }));
      for (const cookie of response.headers.getSetCookie()) {
        const [pair] = cookie.split(";"), i = pair!.indexOf("=");
        jar2.set(pair!.slice(0, i), pair!.slice(i + 1));
      }
      return response;
    };
    const start2 = await (await post2("/sign-in/social", { provider: "oidc", callbackURL: "/sites", errorCallbackURL: "/login" })).json() as { url: string };
    const code2 = secondIdp.issue(start2.url, { ...sub("orig-sub"), email: "ceo@corp.test", email_verified: true });
    const cb2 = await post2(`/callback/oidc?code=${code2}&state=${encodeURIComponent(new URL(start2.url).searchParams.get("state")!)}`, undefined, { "sec-fetch-mode": "navigate" });
    expect(new URL(cb2.headers.get("location")!, origin).searchParams.get("error")).toBe("account_not_linked");
    expect(await (await post2("/get-session")).json()).toBeNull();

    // Original OIDC binding is untouched and still the only OIDC account for this user.
    const accounts = f.db.sqlite.query<{ account_id: string }, [string]>("SELECT account_id FROM account WHERE user_id=? AND provider_id='oidc'").all(origUserId);
    expect(accounts).toEqual([{ account_id: `${idp.issuer}|orig-sub` }]);
  } finally { f.db.close(); secondIdp.stop(); }
});

test("malformed email claims cannot bypass OIDC_ALLOWED_DOMAINS", async () => {
  const f = fixture({ allowedDomains: ["corp.test"] });
  try {
    const malformed = ["corp.test", "@corp.test", "a@evil.com@corp.test", "a @corp.test", "a@corp.test\n", "a@b@corp.test"];
    for (const email of malformed) {
      const result = await f.signIn({ ...sub("mal-1"), email, email_verified: true });
      expect(new URL(result.location, origin).searchParams.get("error"), email).toBeTruthy();
      expect(await f.session(result.jar), email).toBeNull();
      // Also verify oidcValidateUserInfo directly rejects malformed emails.
      const validated = await oidcValidateUserInfo(f.db, baseConfig({ allowedDomains: ["corp.test"] }))({
        user: { email, emailVerified: true },
        source: { action: "create-user", oauth: { providerId: "oidc" } },
      });
      expect(validated?.error, email).toBe("sso_domain_not_allowed");
    }
    expect(f.db.sqlite.query("SELECT count(*) AS n FROM user").get()).toEqual({ n: 0 });
  } finally { f.db.close(); }
});

test("DB unique index blocks duplicate OIDC links under race conditions and translates to account_not_linked", async () => {
  const f = fixture();
  try {
    const first = await f.signIn({ ...sub("race-1"), email: "race@corp.test", email_verified: true });
    const userId = (await f.session(first.jar))!.user.id;
    const ctx = await f.auth.$context;

    // Directly calling adapter.create bypasses oidcValidateUserInfo and oidcAccountHooks (simulating a TOCTOU race):
    // SQLite's idx_account_oidc_user rejects the duplicate insert and the wrapped adapter converts it to APIError account_not_linked.
    let caught: unknown;
    try {
      await ctx.adapter.create({
        model: "account",
        data: {
          id: crypto.randomUUID(),
          accountId: `${idp.issuer}|race-2`,
          providerId: "oidc",
          userId,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ status: "FORBIDDEN", body: { code: "account_not_linked" } });
    expect(
      f.db.sqlite.query<{ n: number }, [string]>("SELECT count(*) AS n FROM account WHERE user_id=? AND provider_id='oidc'").get(userId),
    ).toEqual({ n: 1 });

    // Helper also recognizes wrapped Drizzle/SQLite unique constraint errors.
    expect(isOidcSingleLinkConstraintError({ cause: { code: "SQLITE_CONSTRAINT_UNIQUE", message: "UNIQUE constraint failed: account.user_id, account.provider_id" } })).toBe(true);
    expect(isOidcSingleLinkConstraintError({ code: "SQLITE_CONSTRAINT_UNIQUE", message: "UNIQUE constraint failed: user.email" })).toBe(false);
  } finally { f.db.close(); }
});
