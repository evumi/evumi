import { browserDimensions } from "./browser";
import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import { getDomain } from "tldts";
import { normalizeDomain, type EventInput } from "@evumi/shared";
/** Canonical socket/proxy representation, including IPv4-mapped IPv6. */
export function canonicalAddress(value: string) {
  if (isIP(value) === 4) return value;
  if (isIP(value) !== 6) return 'unknown';
  const host = new URL(`http://[${value}]/`).hostname.slice(1, -1);
  const mapped = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (mapped) {
    const high = parseInt(mapped[1]!, 16), low = parseInt(mapped[2]!, 16);
    return [high >> 8, high & 255, low >> 8, low & 255].join('.');
  }
  return host;
}
export function peerAddress(
  request: Request,
  peer: string | undefined,
  trustProxy: boolean,
) {
  if (trustProxy) {
    const ip = request.headers
      .get("x-forwarded-for")
      ?.split(",")
      .at(-1)
      ?.trim();
    if (ip && isIP(ip)) return canonicalAddress(ip);
  }
  return canonicalAddress(peer || "");
}
/** Strip an optional port and IPv6 brackets, as Plausible's RemoteIP.clean_ip does. */
function cleanAddress(value: string) {
  const ip = value.trim().replace(/((\.\d+)|(\]))(:[0-9]+)$/, "$1");
  return ip.replace(/^\[/, "").replace(/\]$/, "");
}
/**
 * Visitor address for collection, in Plausible's RemoteIP order: x-plausible-ip, cf-connecting-ip,
 * b-forwarded-for, the first x-forwarded-for entry, Forwarded `for=`, then the socket peer.
 * Like Plausible this trusts forwarding headers; security decisions keep using peerAddress.
 * With `berth` (GEO_HEADERS names it), Berth's edge-resolved X-Berth-Client-IP comes first.
 */
export function clientAddress(request: Request, peer: string | undefined, berth = false) {
  const header = (name: string) => request.headers.get(name)?.trim() || "";
  const first = (value: string) => value.split(",")[0]!;
  const forwarded = header("forwarded").match(/for=([^;,]+)/i)?.[1]?.trim().replace(/^"|"$/g, "");
  const berthIP = berth ? cleanAddress(header("x-berth-client-ip")) : "";
  const candidate = (isIP(berthIP) ? berthIP : "") || header("x-plausible-ip") || header("cf-connecting-ip")
    || first(header("b-forwarded-for")) || first(header("x-forwarded-for")) || forwarded || "";
  const ip = candidate && cleanAddress(candidate);
  return canonicalAddress(ip && isIP(ip) ? ip : peer || "");
}
/** Registrable domain (public suffix list, private rules included) or the host itself, as Plausible hashes. */
export function rootDomain(hostname: string) {
  return getDomain(hostname, { allowPrivateDomains: true }) || hostname;
}
export function visitorId(
  salt: string,
  domain: string,
  ip: string,
  ua: string,
) {
  return createHmac("sha256", salt)
    .update(JSON.stringify([domain, ip, ua]))
    .digest("hex")
    .slice(0, 32);
}
export function browserVisitorId(secret: string, siteId: string, hostPartition: string, id: string) {
  return createHmac('sha256', secret).update(JSON.stringify(['evumi.browser.v1', siteId, hostPartition, id])).digest('hex').slice(0, 32);
}
/** Preserve useful referral paths without retaining credentials, query values or fragments. */
export function safeReferrer(value: string, hostname: string) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:', 'android-app:'].includes(url.protocol) || !url.hostname || normalizeDomain(url.hostname) === hostname || url.hostname === 'localhost') return '';
    url.username = ''; url.password = ''; url.search = ''; url.hash = '';
    return url.href;
  } catch { return ''; }
}
export function dimensions(input: EventInput, userAgent: string, headers?: Headers) {
  const ua = userAgent.slice(0, 8192);
  let source = input.utmSource || input.referralSource || '';
  if (!source && input.referrer) {
    try {
      const host = normalizeDomain(new URL(input.referrer).hostname);
      if (host !== input.hostname) source = host;
    } catch {}
  }
  const { browser, browserVersion } = browserDimensions(ua, headers);
  let os = /\b(?:HarmonyOS|OpenHarmony)\b/i.test(ua)
    ? "HarmonyOS"
    : /Android/i.test(ua)
    ? "Android"
    : /iPhone|iPad|iPod|\biOS\b/i.test(ua)
      ? "iOS"
      : /Windows/i.test(ua)
        ? "Windows"
        : /Macintosh|Mac OS X/i.test(ua)
          ? "macOS"
          : /Linux/i.test(ua)
            ? "Linux"
            : "";
  const hintedOS = headers?.get('sec-ch-ua-platform')?.match(/^"(Android|Windows|macOS|Linux|iOS|Chrome OS)"$/)?.[1];
  // An explicit HarmonyOS token is more specific than its Android compatibility hint.
  if (hintedOS && os !== 'HarmonyOS') os = hintedOS;
  let osVersion = (
    ua.match(
      os === "HarmonyOS"
        ? /(?:HarmonyOS|OpenHarmony)[\/ ]?([\d.]+)/i
        : os === "Android"
        ? /Android ([\d.]+)/i
        : os === "iOS"
          ? /(?:CPU (?:iPhone )?OS|iPhone OS|iOS) ([\d_.]+)/i
          : os === "macOS"
            ? /Mac OS X ([\d_]+)/i
            : /$^/,
    )?.[1] || ""
  )
    .replaceAll("_", ".")
    .slice(0, 64);
  const hintedVersion = headers?.get('sec-ch-ua-platform-version')?.match(/^"(\d+(?:\.\d+){0,7})"$/)?.[1];
  if (hintedOS === os && hintedVersion && os !== 'Windows') osVersion = hintedVersion;
  const device = /iPad|Tablet/i.test(ua) ? 'Tablet'
    : /Mobile|iPhone|iPod/i.test(ua) || headers?.get('sec-ch-ua-mobile') === '?1' ? 'Mobile'
    : /Android/i.test(ua) ? 'Tablet' : 'Desktop';
  return {
    browser,
    browserVersion,
    os,
    osVersion,
    device,
    country: "",
    source,
  };
}
