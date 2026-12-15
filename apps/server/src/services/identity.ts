import { browserDimensions } from "./browser";
import { createHash, createHmac, randomBytes } from "node:crypto";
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
  const headers = request.headers;
  const header = (name: string) => headers.get(name)?.trim() || "";
  const first = (value: string) => {
    const comma = value.indexOf(",");
    return comma >= 0 ? value.slice(0, comma) : value;
  };
  const berthIP = berth ? headerAddress(header("x-berth-client-ip")) : undefined;
  if (trusted) {
    const socket = canonicalAddress(peer || "");
    if (!trusted.has(socket)) return { address: socket, edgeHeaders: false, cloudflare: false };
    const walked = walkTrusted([listed(header("x-forwarded-for")), forwardedFor(header("forwarded"))], socket, trusted, header("cf-connecting-ip"));
    return { address: berthIP ?? walked.address, edgeHeaders: true, cloudflare: walked.cloudflare };
  }
  let candidate = berthIP || "";
  if (!candidate) candidate = header("x-plausible-ip") || header("cf-connecting-ip");
  if (!candidate) {
    const bf = header("b-forwarded-for");
    if (bf) candidate = first(bf);
  }
  if (!candidate) {
    const xff = header("x-forwarded-for");
    if (xff) candidate = first(xff);
  }
  if (!candidate) {
    const fwd = header("forwarded");
    if (fwd) candidate = fwd.match(/for=([^;,]+)/i)?.[1]?.trim().replace(/^"|"$/g, "") || "";
  }
  return { address: (candidate && headerAddress(candidate)) || canonicalAddress(peer || ""), edgeHeaders: true, cloudflare: true };
}
/** The visitor address alone; see resolveClient. */
export function clientAddress(request: Request, peer: string | undefined, berth = false, trusted?: TrustedProxies | null) {
  return resolveClient(request, peer, berth, trusted).address;
}
/** Registrable domain (public suffix list, private rules included) or the host itself, as Plausible hashes. */
const ROOT_DOMAIN_CACHE_LIMIT = 2048;
const rootDomainCache = new Map<string, string>();
export function rootDomain(hostname: string) {
  const hit = rootDomainCache.get(hostname);
  if (hit !== undefined) {
    rootDomainCache.delete(hostname);
    rootDomainCache.set(hostname, hit);
    return hit;
  }
  const value = getDomain(hostname, { allowPrivateDomains: true }) || hostname;
  if (rootDomainCache.size >= ROOT_DOMAIN_CACHE_LIMIT) {
    rootDomainCache.delete(rootDomainCache.keys().next().value!);
  }
  rootDomainCache.set(hostname, value);
  return value;
}
function hmacHex32(salt: string, message: string): string {
  if (typeof Bun !== "undefined" && typeof Bun.CryptoHasher === "function") {
    return new Bun.CryptoHasher("sha256", salt).update(message).digest("hex").slice(0, 32);
  }
  return createHmac("sha256", salt).update(message).digest("hex").slice(0, 32);
}
export function visitorId(
  salt: string,
  domain: string,
  ip: string,
  ua: string,
) {
  return hmacHex32(salt, JSON.stringify([domain, ip, ua]));
}
export function visitorIdPair(
  salts: readonly [string, string],
  domain: string,
  ip: string,
  ua: string,
): [string, string] {
  const message = JSON.stringify([domain, ip, ua]);
  return [hmacHex32(salts[0], message), hmacHex32(salts[1], message)];
}
export function browserVisitorId(secret: string, siteId: string, hostPartition: string, id: string) {
  return hmacHex32(secret, JSON.stringify(['evumi.browser.v1', siteId, hostPartition, id]));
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
export function safeReferrer(value: string, hostname: string, parsed?: URL | null) {
  if (!value) return '';
  try {
    const url = parsed ? new URL(parsed.href) : new URL(value);
    if (!['http:', 'https:', 'android-app:'].includes(url.protocol) || !url.hostname || normalizeDomain(url.hostname) === hostname || url.hostname === 'localhost') return '';
    url.username = ''; url.password = ''; url.search = ''; url.hash = '';
    return url.href;
  } catch { return ''; }
}
type CachedAgentDimensions = {
  readonly browser: string;
  readonly browserVersion: string;
  readonly os: string;
  readonly osVersion: string;
  readonly device: string;
};
const AGENT_DIM_CACHE_LIMIT = 4096;
// Per-process random 128-bit seeds prevent offline collision crafting while keeping
// raw User-Agent strings completely absent from the LRU cache keys.
const agentSeedBuf = randomBytes(16);
const agentSeed1 = agentSeedBuf.readBigUInt64LE(0);
const agentSeed2 = agentSeedBuf.readBigUInt64LE(8);
const hasBunHash = typeof Bun !== "undefined" && typeof Bun.hash === "function";
const agentDimCache = new Map<string, CachedAgentDimensions>();
function agentDimDigest(raw: string): string {
  if (hasBunHash) {
    const h1 = Bun.hash(raw, agentSeed1);
    const h2 = Bun.hash(raw, agentSeed2);
    return `${h1.toString(36)}:${h2.toString(36)}:${raw.length}`;
  }
  return createHash("sha256").update(agentSeedBuf).update(raw).digest("base64url");
}
function resolveAgentDimensions(ua: string, headers?: Headers): CachedAgentDimensions {
  const hFull = headers?.get("sec-ch-ua-full-version-list") || "";
  const hUa = headers?.get("sec-ch-ua") || "";
  const hPlatform = headers?.get("sec-ch-ua-platform") || "";
  const hPlatformVer = headers?.get("sec-ch-ua-platform-version") || "";
  const hMobile = headers?.get("sec-ch-ua-mobile") || "";
  const key = agentDimDigest(
    `${ua.length}:${ua}|${hFull.length}:${hFull}|${hUa.length}:${hUa}|${hPlatform.length}:${hPlatform}|${hPlatformVer.length}:${hPlatformVer}|${hMobile.length}:${hMobile}`,
  );
  const hit = agentDimCache.get(key);
  if (hit) {
    agentDimCache.delete(key);
    agentDimCache.set(key, hit);
    return hit;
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
  const hintedOS = hPlatform ? hPlatform.match(/^"(Android|Windows|macOS|Linux|iOS|Chrome OS)"$/)?.[1] : undefined;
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
  const hintedVersion = hPlatformVer ? hPlatformVer.match(/^"(\d+(?:\.\d+){0,7})"$/)?.[1] : undefined;
  if (hintedOS === os && hintedVersion && os !== 'Windows') osVersion = hintedVersion;
  const device = /iPad|Tablet/i.test(ua) ? 'Tablet'
    : /Mobile|iPhone|iPod/i.test(ua) || hMobile === '?1' ? 'Mobile'
    : /Android/i.test(ua) ? 'Tablet' : 'Desktop';
  const resolved: CachedAgentDimensions = { browser, browserVersion, os, osVersion, device };
  if (agentDimCache.size >= AGENT_DIM_CACHE_LIMIT) {
    agentDimCache.delete(agentDimCache.keys().next().value!);
  }
  agentDimCache.set(key, resolved);
  return resolved;
}
export function dimensions(input: EventInput, userAgent: string, headers?: Headers, referrerHost?: string) {
  const ua = userAgent.slice(0, 8192);
  let source = input.utmSource || input.referralSource || '';
  if (!source && input.referrer) {
    if (referrerHost !== undefined) {
      if (referrerHost && referrerHost !== input.hostname) source = referrerHost;
    } else {
      try {
        const host = normalizeDomain(new URL(input.referrer).hostname);
        if (host !== input.hostname) source = host;
      } catch {}
    }
  }
  const agent = resolveAgentDimensions(ua, headers);
  return {
    browser: agent.browser,
    browserVersion: agent.browserVersion,
    os: agent.os,
    osVersion: agent.osVersion,
    device: agent.device,
    country: "",
    source,
  };
}
