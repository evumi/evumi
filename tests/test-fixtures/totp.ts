import { createHmac } from "node:crypto";

/** RFC 6238 code (SHA-1, 6 digits, 30 s) for an otpauth:// URI, as an authenticator app computes it. */
export function totpCode(totpURI: string, at = Date.now()) {
  const secret = new URL(totpURI).searchParams.get("secret");
  if (!secret) throw new Error("otpauth URI has no secret");
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const char of secret.replace(/=+$/, "").toUpperCase()) bits += alphabet.indexOf(char).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g)!.map(byte => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const hmac = createHmac("sha1", key).update(counter).digest();
  const offset = hmac[hmac.length - 1]! & 15;
  return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
