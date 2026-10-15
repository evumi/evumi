import { createHmac } from "node:crypto";
import { isIP } from "node:net";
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
export function dimensions(input: EventInput, ua: string) {
  let source = input.utmSource || input.referralSource || '';
  if (!source && input.referrer) {
    try {
      const host = normalizeDomain(new URL(input.referrer).hostname);
      if (host !== input.hostname) source = host;
    } catch {}
  }
  // These conservative labels are provisional; the full compatibility corpus pins classifier versions in P3.
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "";
  const os = /Android/.test(ua)
    ? "Android"
    : /iPhone|iPad/.test(ua)
      ? "iOS"
      : /Windows/.test(ua)
        ? "Windows"
        : /Macintosh/.test(ua)
          ? "macOS"
          : /Linux/.test(ua)
            ? "Linux"
            : "";
  const browserVersion =
    ua
      .match(
        browser === "Edge"
          ? /Edg\/([\d.]+)/
          : browser === "Firefox"
            ? /Firefox\/([\d.]+)/
            : browser === "Chrome"
              ? /Chrome\/([\d.]+)/
              : browser === "Safari"
                ? /Version\/([\d.]+)/
                : /$^/,
      )?.[1]
      ?.slice(0, 64) || "";
  const osVersion = (
    ua.match(
      os === "Android"
        ? /Android ([\d.]+)/
        : os === "iOS"
          ? /(?:CPU (?:iPhone )?OS|iPhone OS) ([\d_]+)/
          : os === "macOS"
            ? /Mac OS X ([\d_]+)/
            : /$^/,
    )?.[1] || ""
  )
    .replaceAll("_", ".")
    .slice(0, 64);
  return {
    browser,
    browserVersion,
    os,
    osVersion,
    device: /iPad|Tablet/.test(ua)
      ? "Tablet"
      : /Mobile|Android|iPhone/.test(ua)
        ? "Mobile"
        : "Desktop",
    country: "",
    source,
  };
}
