import { expect, test } from "bun:test";
import { createPublicKey, randomBytes, verify } from "node:crypto";
import { Elysia } from "elysia";
import { ControlDatabase } from "@evumi/db";
import type { ServerServices } from "../services";
import { ensureInstanceIdentity } from "../services/instance-identity";
import { wellKnownModule } from "./well-known";

const appUrl = "https://analytics.example.test";
const nonce = randomBytes(32).toString("base64url");

function fixture(db = new ControlDatabase(":memory:"), key = randomBytes(32)) {
  const services = { db, config: { appUrl } } as unknown as ServerServices;
  const app = new Elysia({ aot: false }).use(wellKnownModule(services, key));
  const get = (query = "") => app.handle(new Request(`${appUrl}/.well-known/evumi${query}`));
  return { db, key, get };
}

function verifyProof(token: string, publicJwk: JsonWebKey) {
  const [header, payload, signature] = token.split(".");
  const ok = verify(
    "sha256",
    Buffer.from(`${header}.${payload}`),
    { key: createPublicKey({ key: publicJwk, format: "jwk" }), dsaEncoding: "ieee-p1363" },
    Buffer.from(signature!, "base64url"),
  );
  return { ok, header: JSON.parse(Buffer.from(header!, "base64url").toString()), claims: JSON.parse(Buffer.from(payload!, "base64url").toString()) };
}

test("discovery document describes the instance and is cacheable", async () => {
  const { get } = fixture();
  const response = await get();
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("public, max-age=300");
  const doc = await response.json();
  expect(doc).toMatchObject({
    instance_id: expect.stringMatching(/^evi_/),
    issuer: `${appUrl}/api/auth`,
    app_url: appUrl,
    sdk_api: { base: `${appUrl}/api/sdk/v1`, versions: ["1.0"] },
    oauth: {
      resource: `${appUrl}/api/sdk`,
      scopes: ["reports:read", "sites:write", "offline_access"],
      registration: { dynamic: true, token_endpoint_auth_methods: ["client_secret_basic", "private_key_jwt"] },
    },
    enrollment: { hosts: ["berth"] },
  });
  expect(doc.enrollment_proof).toBeUndefined();
});

test("without an identity key discovery says what to configure", async () => {
  const { get } = fixture(new ControlDatabase(":memory:"), Buffer.alloc(0));
  const response = await get();
  expect(response.status).toBe(503);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({
    error: "instance_identity_unavailable",
    message: "Configure TOKEN_ENCRYPTION_KEY on the server before connecting hosts.",
  });
});

test("instance id is stable across restarts that share the control database", async () => {
  const { db, key, get } = fixture();
  const first = await (await get()).json();
  const restarted = await (await fixture(db, key).get()).json();
  expect(restarted.instance_id).toBe(first.instance_id);
});

test("enrollment nonce returns a proof signed by the instance key", async () => {
  const { db, key, get } = fixture();
  const response = await get(`?enrollment_nonce=${nonce}`);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const doc = await response.json();
  const { ok, header, claims } = verifyProof(doc.enrollment_proof, publicJwkOf(db, key));
  expect(ok).toBe(true);
  expect(header).toMatchObject({ alg: "ES256", kid: doc.instance_id });
  expect(claims).toEqual({
    nonce,
    instance_id: doc.instance_id,
    app_url: appUrl,
    iat: expect.any(Number),
  });
  expect(Math.abs(claims.iat - Date.now() / 1000)).toBeLessThan(60);
});

test("a proof does not verify against a different instance key", async () => {
  const { get } = fixture();
  const doc = await (await get(`?enrollment_nonce=${nonce}`)).json();
  const other = fixture();
  const { ok } = verifyProof(doc.enrollment_proof, publicJwkOf(other.db, other.key));
  expect(ok).toBe(false);
});

test("malformed enrollment nonces are rejected", async () => {
  const { get } = fixture();
  const response = await get("?enrollment_nonce=short");
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "invalid_enrollment_nonce" });
});

function publicJwkOf(db: ControlDatabase, key: Buffer): JsonWebKey {
  return ensureInstanceIdentity(db, key).publicJwk;
}
