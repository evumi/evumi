import { browserDimensions } from "./browser";
import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import { getDomain } from "tldts";
import { normalizeDomain, type EventInput } from "@evumi/shared";
import { canonicalAddress, isCloudflareAddress, isCloudflareWorkerAddress, type TrustedProxies } from "./trusted-proxies";
export { canonicalAddress };
export function peerAddress(
  request: Request,
  peer: string | undefined,
  trustProxy: boolean,
  trusted?: TrustedProxies | null,
) {
  // TRUSTED_PROXIES, when set, replaces TRUST_PROXY's "last X-Forwarded-For entry" rule.
  if (trusted) {
    const socket = canonicalAddress(peer || "");
    if (!trusted.has(socket)) return socket;
    return walkTrusted([listed(request.headers.get("x-forwarded-for"))], socket, trusted, request.headers.get("cf-connecting-ip") || "").address;
  }
  if (trustProxy) {
    const ip = request.headers
      .get("x-forwarded-for")
      ?.split(",")
      .at(-1)
      ?.trim();
    if (ip && isIP(ip) && !ip.includes("%")) return canonicalAddress(ip);
  }
  return canonicalAddress(peer || "");
}
/** Strip an optional port and IPv6 brackets, as Plausible's RemoteIP.clean_ip does. */
function cleanAddress(value: string) {
  const ip = value.trim().replace(/((\.\d+)|(\]))(:[0-9]+)$/, "$1");
  return ip.replace(/^\[/, "").replace(/\]$/, "");
}
/** One address from a header value, canonical; undefined for anything else (an IPv6 zone ID included). */
function headerAddress(value: string) {
  const ip = cleanAddress(value);
  return isIP(ip) && !ip.includes("%") ? canonicalAddress(ip) : undefined;
}
/** Comma-separated header entries; repeated headers arrive joined by ", ". */
const listed = (value: string | null) => (value || "").split(",").map(entry => entry.trim()).filter(Boolean);
/** The `for=` value of each Forwarded element, nearest hop last. */
const forwardedFor = (value: string | null) =>
  listed(value).map(element => element.match(/(?:^|;)\s*for=([^;]*)/i)?.[1]?.trim().replace(/^"|"$/g, "") || "");
/**
 * Walk forwarding chains from the (trusted) socket peer towards the visitor. Each trusted hop
 * appended the address it received from, so the first untrusted entry is the visitor and the
 * trusted hop before it is the one that saw the visitor.
 *
 * At a Cloudflare hop (the socket peer or a listed chain entry in Cloudflare's published ranges)
 * the walk stops and the visitor is Cloudflare's CF-Connecting-IP: Cloudflare sets it and a Worker
 * cannot override it, while the chain left of that hop is whatever the sender wrote, and every
 * Cloudflare customer's Workers connect from Cloudflare's ranges. Only then is `cloudflare` true:
 * the hop adjacent to the visitor is Cloudflare, so its location headers can describe the visitor.
 * A CF-Connecting-IP in Cloudflare's Workers range marks a Worker subrequest, not a visitor: that
 * address is kept, but `cloudflare` is false.
 *
 * Chains are tried in order (X-Forwarded-For, then Forwarded). Without an untrusted entry (an
 * all-trusted intranet chain, or a value that is not an address) the farthest trusted hop is used.
 */
function walkTrusted(chains: string[][], socket: string, trusted: TrustedProxies, cfConnectingIP: string) {
  const viaCloudflare = (hop: string) => {
    const visitor = headerAddress(cfConnectingIP);
    return { address: visitor ?? hop, cloudflare: !!visitor && !isCloudflareWorkerAddress(visitor) };
  };
  if (isCloudflareAddress(socket)) return viaCloudflare(socket);
  let farthest: string | undefined;
  for (const chain of chains) {
    let last: string | undefined;
    for (let i = chain.length - 1; i >= 0; i--) {
      const address = headerAddress(chain[i]!);
      if (!address) break;
      if (!trusted.has(address)) return { address, cloudflare: false };
      if (isCloudflareAddress(address)) return viaCloudflare(address);
      last = address;
    }
    farthest ??= last;
  }
  return { address: farthest ?? socket, cloudflare: false };
}
/**
 * The visitor address for collection, and which edge location headers may describe it:
 * `edgeHeaders` is false when no forwarding or location header counts (a peer TRUSTED_PROXIES does
 * not list); `cloudflare` says whether the `cloudflare` GEO_HEADERS source may be read.
 */
export type ClientResolution = { address: string; edgeHeaders: boolean; cloudflare: boolean };
/**
 * Visitor address for collection.
 *
 * Without TRUSTED_PROXIES, Plausible's RemoteIP order: x-plausible-ip, cf-connecting-ip,
 * b-forwarded-for, the first x-forwarded-for entry, Forwarded `for=`, then the socket peer.
 * Like Plausible this trusts forwarding headers; security decisions keep using peerAddress.
 * With `berth` (GEO_HEADERS names it), Berth's edge-resolved X-Berth-Client-IP comes first.
 * Every configured edge location source may be read.
 *
 * With TRUSTED_PROXIES, headers count only when the socket peer is trusted. Then: X-Berth-Client-IP
 * (berth; Berth's edge removes client-sent X-Berth-* values), else the walk over X-Forwarded-For and
 * then Forwarded `for=` (see walkTrusted), which takes CF-Connecting-IP at a Cloudflare hop, else
 * the farthest trusted hop, else the peer. X-Plausible-IP and B-Forwarded-For are ignored: Cloudflare
 * and nginx pass a client-sent value through, so they prove nothing. Cloudflare location headers
 * count only when the walk reached the visitor through a Cloudflare hop.
 */
export function resolveClient(request: Request, peer: string | undefined, berth = false, trusted?: TrustedProxies | null): ClientResolution {
  const header = (name: string) => request.headers.get(name)?.trim() || "";
  const first = (value: string) => value.split(",")[0]!;
  const berthIP = berth ? headerAddress(header("x-berth-client-ip")) : undefined;
  if (trusted) {
    const socket = canonicalAddress(peer || "");
    if (!trusted.has(socket)) return { address: socket, edgeHeaders: false, cloudflare: false };
    const walked = walkTrusted([listed(header("x-forwarded-for")), forwardedFor(header("forwarded"))], socket, trusted, header("cf-connecting-ip"));
    return { address: berthIP ?? walked.address, edgeHeaders: true, cloudflare: walked.cloudflare };
  }
  const forwarded = header("forwarded").match(/for=([^;,]+)/i)?.[1]?.trim().replace(/^"|"$/g, "");
  const candidate = berthIP || header("x-plausible-ip") || header("cf-connecting-ip")
    || first(header("b-forwarded-for")) || first(header("x-forwarded-for")) || forwarded || "";
  return { address: (candidate && headerAddress(candidate)) || canonicalAddress(peer || ""), edgeHeaders: true, cloudflare: true };
}
/** The visitor address alone; see resolveClient. */
export function clientAddress(request: Request, peer: string | undefined, berth = false, trusted?: TrustedProxies | null) {
  return resolveClient(request, peer, berth, trusted).address;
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
/**
 * How a site identifies the visitor of one hostname: the domain partition hashed with the daily
 * salt and, when the site uses browser IDs and one was sent, the stable hash. Collection and
 * payment attribution tokens both go through here, so they always name the same visitor.
 * Plausible hashes the registrable root domain, so subdomains share a visitor. Hosts under the
 * site's own root keep its historical identity; other roots stay partitioned unless cross-domain.
 */
export function identityScope(
  site: { id: string; domain: string },
  preferences: { crossDomain: boolean; visitorIdentity: "cookieless" | "browser" },
  hostname: string,
  browserId: string | undefined,
  secret: string,
) {
  const root = rootDomain(hostname);
  const sameRoot = preferences.crossDomain || root === rootDomain(site.domain);
  return {
    identityDomain: sameRoot ? site.domain : JSON.stringify([site.domain, root]),
    stableId: preferences.visitorIdentity === "browser" && browserId
      ? browserVisitorId(secret, site.id, sameRoot ? "" : root, browserId)
      : undefined,
  };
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
