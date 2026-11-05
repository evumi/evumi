import { createPrivateKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import type { ControlDatabase } from "@evumi/db";
import { HttpError } from "@evumi/shared";
import { seal, unseal } from "./sealed-credentials";

const SEAL_CONTEXT = "instance_identity";

export type InstanceIdentity = {
  instanceId: string;
  publicJwk: JsonWebKey & { kid: string };
  privateKey: KeyObject;
};

type IdentityRow = { instance_id: string; public_jwk: string; private_key_sealed: string };

/** The key is optional for the rest of Evumi, so a missing one is a 503 that says what to configure. */
export const IDENTITY_KEY_MISSING = "Configure TOKEN_ENCRYPTION_KEY on the server before connecting hosts.";

export function identityKey(raw = process.env.TOKEN_ENCRYPTION_KEY) {
  return Buffer.from(raw ?? "", "base64");
}

export function ensureInstanceIdentity(db: ControlDatabase, key: Buffer): InstanceIdentity {
  if (key.length !== 32) throw new HttpError(503, IDENTITY_KEY_MISSING);
  const read = () =>
    db.sqlite
      .query<IdentityRow, []>("SELECT instance_id, public_jwk, private_key_sealed FROM instance_identity WHERE id = 1")
      .get();
  let row = read();
  if (!row) {
    const instanceId = `evi_${randomBytes(18).toString("base64url")}`;
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const publicJwk = { ...publicKey.export({ format: "jwk" }), alg: "ES256", use: "sig", kid: instanceId };
    db.sqlite
      .query("INSERT OR IGNORE INTO instance_identity (id, instance_id, public_jwk, private_key_sealed, created_at) VALUES (1, ?, ?, ?, ?)")
      .run(
        instanceId,
        JSON.stringify(publicJwk),
        seal(privateKey.export({ format: "jwk" }), key, SEAL_CONTEXT),
        Date.now(),
      );
    row = read();
  }
  if (!row) throw new Error("instance_identity row missing after insert");
  return {
    instanceId: row.instance_id,
    publicJwk: JSON.parse(row.public_jwk),
    privateKey: createPrivateKey({ key: unseal<JsonWebKey>(row.private_key_sealed, key, SEAL_CONTEXT), format: "jwk" }),
  };
}

export function signEnrollmentProof(identity: InstanceIdentity, claims: Record<string, unknown>) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signingInput = `${encode({ alg: "ES256", typ: "JWT", kid: identity.publicJwk.kid })}.${encode(claims)}`;
  const signature = sign("sha256", Buffer.from(signingInput), { key: identity.privateKey, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${signature.toString("base64url")}`;
}
