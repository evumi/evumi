import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { ControlDatabase } from "@evumi/db";
import type { IngestQueue } from "@evumi/queue";
import { createApp } from "./server";
import { HostEnrollment } from "./services/host-enrollment";
import type { ServerConfig } from "./types";

const origin = "http://localhost:8787";
const audience = origin + "/api/sdk";
// jwks_uri must be HTTPS on a public host; the JWKS fetch is answered below without a network.
const panel = "https://panel.berth-host.com";
const jwksUri = panel + "/.well-known/evumi-jwks.json";
const redirectUri = panel + "/integrations/evumi/callback";
const clientId = "berth-managed-client";
const verifier = "c".repeat(64);
const challenge = createHash("sha256").update(verifier).digest("base64url");

// The app seals the instance identity with TOKEN_ENCRYPTION_KEY; pin it to this file's key so a
// developer's .env (which Bun loads) cannot break the fixtures.
const previousKey = process.env.TOKEN_ENCRYPTION_KEY;
beforeAll(() => { process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64"); });
afterAll(() => { if (previousKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY; else process.env.TOKEN_ENCRYPTION_KEY = previousKey; });

const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const publicJwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "berth-1", alg: "ES256", use: "sig" };
const realFetch = globalThis.fetch;
let jwksFetches = 0;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (String(input) === jwksUri) { jwksFetches++; return Response.json({ keys: [publicJwk] }); }
  return realFetch(input as RequestInfo, init);
}) as typeof fetch;
afterAll(() => { globalThis.fetch = realFetch; });

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
async function clientAssertion(sub = clientId) {
  const now = Math.floor(Date.now() / 1000);
  const input = `${b64({ alg: "ES256", kid: "berth-1", typ: "JWT" })}.${b64({
    iss: sub, sub, aud: origin + "/api/auth/oauth2/token", iat: now, exp: now + 120, jti: crypto.randomUUID(),
  })}`;
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, new TextEncoder().encode(input));
  return `${input}.${Buffer.from(signature).toString("base64url")}`;
}

async function fixture() {
  const db = new ControlDatabase(":memory:");
  const config: ServerConfig = {
    appUrl: origin, authSecret: crypto.randomUUID() + crypto.randomUUID(), allowSignup: true, trustProxy: false,
    internalSecret: crypto.randomUUID(), port: 8787, analyticsPort: 8788, analyticsUrl: "http://127.0.0.1:9",
    sqlitePath: ":memory:", redisUrl: "redis://localhost:6379", dataDir: "/tmp", importsDir: "/tmp",
  };
  const app = createApp({
    config, db, getPeer: () => "192.0.2.80",
    queue: { enqueue: async () => {}, health: async () => {} } as unknown as IngestQueue,
  });
  const request = (path: string, init: RequestInit = {}) => app.handle(new Request(origin + path, init));
  const signUp = await request("/api/auth/sign-up/email", {
    method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ name: "Owner", email: "berth-owner@example.test", password: crypto.randomUUID() }),
  });
  expect(signUp.status).toBe(200);
  const { user } = await signUp.json();
  const cookie = signUp.headers.getSetCookie().map((v) => v.split(";")[0]).join("; ");
  const team = db.teams(user.id)[0]!;
  const site = db.createSite(user.id, team.id, "shop.berth-app.com", "UTC");

  // The enrollment Berth answers; HostEnrollment saves the managed private_key_jwt client.
  const enrollment = new HostEnrollment(db, origin, panel + "/api/v1/evumi/enroll", "config-token", Buffer.alloc(32, 9), (async () => Response.json({
    contract: 1, provider_id: "berth-provider",
    client: { client_id: clientId, client_name: "Berth", redirect_uris: [redirectUri], token_endpoint_auth_method: "private_key_jwt", jwks_uri: jwksUri, scopes: ["reports:read", "offline_access"] },
    host: { kind: "berth", panel_url: panel, account: { id: "acct-1", name: "Acme" } },
  })) as unknown as typeof fetch);
  await enrollment.enroll();

  async function code() {
    db.sqlite.query('DELETE FROM "oauthConsent" WHERE "clientId"=?').run(clientId);
    const params = new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: redirectUri, scope: "reports:read offline_access", state: "s",
      code_challenge: challenge, code_challenge_method: "S256", resource: audience, evumi_site_hint: "shop.berth-app.com",
    });
    const authorize = await request("/api/auth/oauth2/authorize?" + params, { headers: { cookie }, redirect: "manual" });
    const target = authorize.headers.get("location")!;
    expect(target).toContain("/oauth/consent?");
    const consent = await request("/api/sdk/consent", {
      method: "POST", headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ oauth_query: new URL(target, origin).search.slice(1), accept: true, teamId: team.id, siteIds: [site.id] }),
    });
    expect(consent.status).toBe(200);
    return new URL((await consent.json()).redirectUri).searchParams.get("code")!;
  }
  const exchange = async (authCode: string) => request("/api/auth/oauth2/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", code: authCode, redirect_uri: redirectUri, code_verifier: verifier, resource: audience,
      client_id: clientId, client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", client_assertion: await clientAssertion(),
    }),
  });
  return { db, request, site, code, exchange };
}

test("an enrolled Berth host exchanges a code with private_key_jwt against its panel JWKS", async () => {
  const f = await fixture();
  try {
    const response = await f.exchange(await f.code());
    expect(response.status).toBe(200);
    const tokens = await response.json();
    expect(tokens.access_token).toBeString();
    expect(tokens.refresh_token).toBeString();
    expect(jwksFetches).toBeGreaterThan(0);
    const grant = await f.request("/api/sdk/v1/grant", { headers: { authorization: "Bearer " + tokens.access_token } });
    expect(grant.status).toBe(200);
    expect((await grant.json()).sites.map((s: { id: string }) => s.id)).toEqual([f.site.id]);
  } finally { f.db.close(); }
});

test("a host stops being trusted once its enrollment is no longer active", async () => {
  const f = await fixture();
  try {
    const authCode = await f.code();
    // The client row stays enabled, so only the enrollment status decides.
    f.db.sqlite.query("UPDATE host_enrollments SET status='deregistered' WHERE client_id=?").run(clientId);
    const response = await f.exchange(authCode);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_client" });
  } finally { f.db.close(); }
});

test("enrolled panel origins are not trusted for dynamic client registration", async () => {
  const f = await fixture();
  try {
    const response = await f.request("/api/auth/oauth2/register", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Impostor", software_id: "evumi-analytics-host", redirect_uris: ["https://impostor.berth-host.com/cb"],
        token_endpoint_auth_method: "private_key_jwt", jwks_uri: jwksUri, scope: "reports:read offline_access",
        grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
      }),
    });
    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).toContain("jwks_uri");
  } finally { f.db.close(); }
});
