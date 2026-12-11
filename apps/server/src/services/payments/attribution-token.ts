import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { PAYMENT_ATTRIBUTION_PREFIX, PAYMENT_ATTRIBUTION_TTL_MS } from "@evumi/shared";

/**
 * A payment attribution token names the anonymous visitor that started a checkout, so the
 * provider's webhook can hand it back. It holds the visitor hashes collection would compute for
 * that request and the time of issue; never an IP address, a User-Agent or a browser ID.
 *
 * It is sealed with AES-256-GCM under a key derived from the server secret, with the site id as
 * associated data. Nobody outside the server can read it, forge one or change the visitor inside,
 * and a token issued for one site does not open for another. Holding a token only lets the holder
 * attach that visit to a payment the provider itself signs.
 */
const VERSION = 1;
const HASH = /^[0-9a-f]{32}$/;
/** Clock difference tolerated between this server and the provider. */
export const ATTRIBUTION_CLOCK_SKEW_MS = 10 * 60_000;

/** Separate from every other use of the server secret. */
export const attributionKey = (secret: string) =>
  createHmac("sha256", secret).update("evumi.payments.attribution.v1").digest();
const associatedData = (siteId: string) => Buffer.from(`evumi.payments.attribution\0${siteId}`);

export function issueAttributionToken(key: Buffer, siteId: string, visitorIds: string[], now = Date.now()) {
  const ids = [...new Set(visitorIds)];
  if (!ids.length || ids.length > 3 || ids.some((id) => !HASH.test(id))) throw new Error("Invalid visitor identity");
  const plain = Buffer.alloc(6 + ids.length * 16);
  plain.writeUInt8(VERSION, 0);
  plain.writeUInt32BE(Math.floor(now / 1000), 1);
  plain.writeUInt8(ids.length, 5);
  ids.forEach((id, index) => Buffer.from(id, "hex").copy(plain, 6 + index * 16));
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(associatedData(siteId));
  const sealed = Buffer.concat([cipher.update(plain), cipher.final()]);
  return PAYMENT_ATTRIBUTION_PREFIX + Buffer.concat([nonce, cipher.getAuthTag(), sealed]).toString("base64url");
}

export type AttributionClaim = { visitorIds: string[]; issuedAt: number };
export type AttributionRead =
  | { ok: true; claim: AttributionClaim }
  /** invalid: not a token of this site (forged, altered, another site's). expired: too old for this checkout. */
  | { ok: false; reason: "invalid" | "expired" };

/** Whether a provider field could be a token at all; other values (a cart id) are left alone. */
export const looksLikeAttributionToken = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 200 && value.startsWith(PAYMENT_ATTRIBUTION_PREFIX) && /^[A-Za-z0-9_-]+$/.test(value);

/**
 * Opens a token for a site. `at` is when the provider says the checkout or invoice was created:
 * the token must have been issued at most 24 hours before it, so a slow payment method or a
 * redelivered webhook does not lose attribution while an old token cannot be reused later.
 */
export function readAttributionToken(key: Buffer, siteId: string, token: string, at: number, ttl = PAYMENT_ATTRIBUTION_TTL_MS): AttributionRead {
  if (!looksLikeAttributionToken(token)) return { ok: false, reason: "invalid" };
  const bytes = Buffer.from(token.slice(PAYMENT_ATTRIBUTION_PREFIX.length), "base64url");
  if (bytes.length < 28 + 6 + 16 || bytes.length > 28 + 6 + 3 * 16) return { ok: false, reason: "invalid" };
  let plain: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    decipher.setAAD(associatedData(siteId));
    decipher.setAuthTag(bytes.subarray(12, 28));
    plain = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  const count = plain.length >= 6 ? plain.readUInt8(5) : 0;
  if (plain.readUInt8(0) !== VERSION || count < 1 || count > 3 || plain.length !== 6 + count * 16) return { ok: false, reason: "invalid" };
  const issuedAt = plain.readUInt32BE(1) * 1000;
  // Issued after the checkout it arrived with: not a token for this checkout.
  if (issuedAt - at > ATTRIBUTION_CLOCK_SKEW_MS) return { ok: false, reason: "invalid" };
  if (at - issuedAt > ttl) return { ok: false, reason: "expired" };
  const visitorIds = Array.from({ length: count }, (_, index) => plain.subarray(6 + index * 16, 22 + index * 16).toString("hex"));
  return { ok: true, claim: { visitorIds, issuedAt } };
}
