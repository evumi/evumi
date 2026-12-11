/**
 * The one definition of the JavaScript error event contract. The tracker builds the event
 * with it and the Evumi Errors report reads stored events with it. No imports, so servers and
 * reports can load it without the browser tracker.
 */

/** Custom event name sent by captureException and captureErrors. The Errors report reads this name. */
export const ERROR_EVENT_NAME = "JavaScript Error";

/** Where the failing code came from, judged by its top stack frame. */
export const ERROR_ORIGINS = ["own", "third-party", "inline", "unknown", "extension", "opaque"] as const;
export type ErrorOrigin = (typeof ERROR_ORIGINS)[number];
/** Origins that are not the site's own issues: counted in a noise bucket, never listed as issues. */
export const ERROR_NOISE_ORIGINS: readonly ErrorOrigin[] = ["extension", "opaque"];
/** How the error reached the tracker. */
export const ERROR_SOURCES = ["manual", "boundary", "window", "promise", "native"] as const;
export type ErrorSource = (typeof ERROR_SOURCES)[number];

/** Fingerprint of a filtered error: all noise of one origin shares it. */
export const ERROR_NOISE_FINGERPRINT = "0000000000000000";

/** Limits of the event properties. All sit inside the collector's custom-property limits (30 properties, 2000 bytes per value). */
export const ERROR_LIMITS = {
  messageChars: 300,
  typeChars: 80,
  releaseChars: 100,
  frames: 5,
  frameFunctionChars: 60,
  framePathChars: 120,
  /** UTF-8 bytes of the stack property. */
  stackBytes: 1200,
  maxPerPage: 10,
  dedupeWindowMs: 60_000,
} as const;

export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}

/** Longest prefix of at most `chars` code units and `bytes` UTF-8 bytes without splitting a surrogate pair. */
export function clipErrorText(text: string, chars: number, bytes = chars * 4): string {
  let out = text.length > chars ? text.slice(0, chars) : text;
  if (out.length < text.length && /[\ud800-\udbff]$/.test(out)) out = out.slice(0, -1);
  while (utf8ByteLength(out) > bytes) {
    out = out.slice(0, -1);
    if (/[\ud800-\udbff]$/.test(out)) out = out.slice(0, -1);
  }
  return out;
}

const DATA_URL = /\bdata:(?:[a-z0-9.+_-]+\/[a-z0-9.+_-]+)?(?:;[a-z0-9.+_-]+(?:=[^\s,;"'<>)\]}]+)?)*,[^\s"'})\]]+/gi;
const URL_WITH_QUERY = /\b([a-z][a-z0-9+.-]*:\/\/[^\s"'<>?#)\]}]*)[?#][^\s"'<>)\]}]*/gi;
const LOCAL_HOME_WIN = /(\b[A-Za-z]:[\\/]+Users[\\/]+)(?!\[user\])[^\\/\s"'<>)\]}:]+/gi;
const LOCAL_HOME_UNIX = /(^|[\s"'(\[=,;<>@]|file:\/\/)(\/(?:Users|home)\/)(?!\[user\])[^/\s"'<>)\]}:]+/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9-])/g;
const JWT = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const SECRET_PAIR = /\b((?:access|refresh|id|api|auth|session|csrf|xsrf)?[_-]?(?:token|secret|password|passwd|pwd|apikey|api[_-]key|authorization|signature|sig|key)\b["']?\s*[:=]\s*["']?)[^\s"'&,;)]+/gi;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const IPV6 = /(^|[\s"'(\[=,;<>])((?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,6}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5})?|(?:[0-9a-f]{1,4}:){1,7}:|:(?::[0-9a-f]{1,4}){1,7}|::(?:ffff:)?(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))(?=$|[\s"')\].,;<>/?#]|:\d)/gi;
const IPV4 = /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g;
const PARENS_PHONE = /(?:\+\d{1,3}[\s.-]?)?\(\d{2,4}\)[\s.-]?\d{3,4}[\s.-]?\d{3,4}\b/g;
const INTL_PHONE = /\+\d{1,3}(?:[\s.-]\d{2,5}){2,4}\b/g;
const DOT_PHONE = /\b\d{3}\.\d{3}\.\d{4}\b/g;
const GROUPED_DIGITS = /\b\d{3,6}(?:[ -]\d{3,6}){2,4}\b/g;
const LONG_TOKEN = /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}\b/g;
const LONG_HEX = /\b[0-9a-f]{16,}\b/gi;
const LONG_DIGITS = /\b\d{6,}\b/g;

/**
 * Removes sensitive strings from free text and paths: inline data: payloads, URL queries/fragments,
 * local OS home usernames, emails, bearer/JWT tokens, secret key-value pairs, UUIDs, IPv4/IPv6
 * addresses, separated phone/card numbers, long opaque tokens, and 6+ digit runs.
 */
export function scrubErrorText(text: string): string {
  return text
    .replace(DATA_URL, "[data]")
    .replace(URL_WITH_QUERY, "$1")
    .replace(LOCAL_HOME_UNIX, "$1$2[user]")
    .replace(LOCAL_HOME_WIN, "$1[user]")
    .replace(EMAIL, "[email]")
    .replace(JWT, "[token]")
    .replace(BEARER, "$1 [token]")
    .replace(SECRET_PAIR, "$1[redacted]")
    .replace(UUID, "[id]")
    .replace(IPV6, "$1[ip]")
    .replace(IPV4, "[ip]")
    .replace(PARENS_PHONE, "[num]")
    .replace(INTL_PHONE, (match) => (match.replace(/\D/g, "").length >= 8 ? "[num]" : match))
    .replace(DOT_PHONE, "[num]")
    .replace(GROUPED_DIGITS, (match) => (match.replace(/\D/g, "").length >= 10 ? "[num]" : match))
    .replace(LONG_HEX, "[token]")
    .replace(LONG_TOKEN, "[token]")
    .replace(LONG_DIGITS, "[num]");
}

/**
 * Normalizes a release identifier (e.g. `app@1.4.2`, git SHA, `1.2.3.4`, `20261211`) without
 * running free-text PII scrubbers that would corrupt versions, build numbers, or commit hashes.
 */
export function sanitizeErrorRelease(release: string): string {
  const cleaned = release.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return clipErrorText(cleaned, ERROR_LIMITS.releaseChars);
}
