import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import { normalizeDomain, type EventInput } from "@evumi/shared";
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
    if (ip && isIP(ip)) return ip;
  }
  return peer || "unknown";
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
export function dimensions(input: EventInput, ua: string) {
  let source = input.utmSource;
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
