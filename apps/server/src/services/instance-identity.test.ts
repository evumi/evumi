import { test, expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { ControlDatabase } from "@evumi/db";
import { ensureInstanceIdentity } from "./instance-identity";

test("instance identity is created once and reused on later starts", () => {
  const db = new ControlDatabase(":memory:");
  try {
    const key = randomBytes(32);
    const first = ensureInstanceIdentity(db, key);
    const second = ensureInstanceIdentity(db, key);
    expect(first.instanceId).toMatch(/^evi_/);
    expect(second.instanceId).toBe(first.instanceId);
    expect(db.sqlite.query("SELECT COUNT(*) AS n FROM instance_identity").get()).toEqual({ n: 1 });
    expect(first.publicJwk).toMatchObject({ kty: "EC", crv: "P-256", alg: "ES256", kid: first.instanceId });
    expect(first.publicJwk).not.toHaveProperty("d");
  } finally {
    db.close();
  }
});

test("the stored private key is sealed and needs the original encryption key", () => {
  const db = new ControlDatabase(":memory:");
  try {
    const key = randomBytes(32);
    ensureInstanceIdentity(db, key);
    const row = db.sqlite.query<{ private_key_sealed: string }, []>("SELECT private_key_sealed FROM instance_identity").get()!;
    expect(row.private_key_sealed).not.toContain('"d"');
    expect(() => ensureInstanceIdentity(db, randomBytes(32))).toThrow();
  } finally {
    db.close();
  }
});

test("a short encryption key is rejected before any row is written", () => {
  const db = new ControlDatabase(":memory:");
  try {
    expect(() => ensureInstanceIdentity(db, randomBytes(16))).toThrow("TOKEN_ENCRYPTION_KEY");
    expect(db.sqlite.query("SELECT COUNT(*) AS n FROM instance_identity").get()).toEqual({ n: 0 });
  } finally {
    db.close();
  }
});
