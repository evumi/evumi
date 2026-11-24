import { isIP } from "node:net";

/**
 * Canonical socket/proxy representation, including IPv4-mapped IPv6. Anything that is not a plain
 * address, an IPv6 zone ID ("fe80::1%eth0") included, is "unknown".
 */
export function canonicalAddress(value: string) {
  if (isIP(value) === 4) return value;
  if (isIP(value) !== 6 || value.includes("%")) return "unknown";
  const host = new URL(`http://[${value}]/`).hostname.slice(1, -1);
  const mapped = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (mapped) {
    const high = parseInt(mapped[1]!, 16), low = parseInt(mapped[2]!, 16);
    return [high >> 8, high & 255, low >> 8, low & 255].join(".");
  }
  return host;
}

/**
 * Cloudflare's published edge ranges, bundled so startup never depends on the network.
 * Source: https://www.cloudflare.com/ips-v4 and https://www.cloudflare.com/ips-v6, retrieved 2026-11-24.
 * Refresh this list when Cloudflare announces a change (https://www.cloudflare.com/ips/).
 */
export const cloudflareRanges = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18",
  "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17",
  "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32",
  "2a06:98c0::/29", "2c0f:f248::/32",
] as const;
/**
 * Cloudflare's Workers subrequests reach other origins from this range (CF-Connecting-IP
 * 2a06:98c0:3600::103). As a client address it marks a Worker, not a visitor Cloudflare saw.
 */
export const cloudflareWorkerRanges = ["2a06:98c0::/29"] as const;

/**
 * Named groups. `private` is RFC 1918, the RFC 6598 shared address space (100.64.0.0/10, used by
 * carrier NAT, Tailscale and some platform ingress networks; never a public visitor address) and
 * IPv6 unique local addresses. Link-local ranges are left out: proxies rarely use them, and
 * 169.254.0.0/16 holds cloud metadata services. List 169.254.0.0/16 or fe80::/10 explicitly if needed.
 */
export const trustedProxyKeywords = {
  loopback: ["127.0.0.0/8", "::1/128"],
  private: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7"],
  cloudflare: cloudflareRanges,
} as const satisfies Record<string, readonly string[]>;
export type TrustedProxyKeyword = keyof typeof trustedProxyKeywords;

export type TrustedProxies = {
  /** Keywords in the order configured. */
  keywords: TrustedProxyKeyword[];
  /** Number of explicit IP/CIDR entries. */
  customRanges: number;
  /** Whether an address (any notation, IPv4-mapped IPv6 included) belongs to a trusted range. */
  has(address: string | null | undefined): boolean;
};

type Range = { family: 4 | 6; prefix: number; network: bigint };

/** Numeric value of a canonical address (see canonicalAddress: IPv4, or compressed hexadecimal IPv6). */
function numeric(address: string): { family: 4 | 6; value: bigint } | null {
  if (isIP(address) === 4)
    return { family: 4, value: address.split(".").reduce((sum, part) => (sum << 8n) | BigInt(Number(part)), 0n) };
  if (isIP(address) !== 6 || address.includes(".")) return null;
  const [head, tail] = address.split("::") as [string, string | undefined];
  const left = head ? head.split(":") : [], right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  if (groups.length !== 8) return null;
  return { family: 6, value: groups.reduce((sum, group) => (sum << 16n) | BigInt(parseInt(group, 16)), 0n) };
}

const masked = (value: bigint, family: 4 | 6, prefix: number) => value >> BigInt((family === 4 ? 32 : 128) - prefix);

function parseRange(entry: string): Range | null {
  const [address = "", prefixText, extra] = entry.split("/");
  if (extra !== undefined || !isIP(address) || address.includes("%")) return null;
  const canonical = canonicalAddress(address);
  const parsed = numeric(canonical);
  if (!parsed) return null;
  let prefix = parsed.family === 4 ? 32 : 128;
  if (prefixText !== undefined) {
    if (!/^\d{1,3}$/.test(prefixText)) return null;
    prefix = Number(prefixText);
    // An IPv4-mapped IPv6 range (::ffff:a.b.c.d/96+) becomes the IPv4 range it covers.
    if (isIP(address) === 6 && parsed.family === 4) {
      if (prefix < 96) return null;
      prefix -= 96;
    }
    if (prefix > (parsed.family === 4 ? 32 : 128)) return null;
  }
  return { family: parsed.family, prefix, network: masked(parsed.value, parsed.family, prefix) };
}

/**
 * Parse TRUSTED_PROXIES: comma-separated IP addresses, CIDR ranges (IPv4 or IPv6) and the
 * keywords loopback, private and cloudflare. Empty means unset (null). Invalid entries fail startup.
 */
export function parseTrustedProxies(value = ""): TrustedProxies | null {
  const entries = value.split(",").map(entry => entry.trim()).filter(Boolean);
  if (!entries.length) return null;
  const keywords: TrustedProxyKeyword[] = [];
  const ranges: Range[] = [];
  let customRanges = 0;
  for (const entry of entries) {
    const keyword = entry.toLowerCase();
    if (Object.hasOwn(trustedProxyKeywords, keyword)) {
      if (keywords.includes(keyword as TrustedProxyKeyword)) continue;
      keywords.push(keyword as TrustedProxyKeyword);
      for (const range of trustedProxyKeywords[keyword as TrustedProxyKeyword]) ranges.push(parseRange(range)!);
      continue;
    }
    const range = parseRange(entry);
    if (!range)
      throw new Error(`TRUSTED_PROXIES: invalid entry "${entry}"; use IP addresses, CIDR ranges (such as 10.0.0.0/8 or fd00::/8) or ${Object.keys(trustedProxyKeywords).join(", ")}`);
    ranges.push(range);
    customRanges++;
  }
  return { keywords, customRanges, has: matcher(ranges) };
}

function matcher(ranges: Range[]) {
  return (address: string | null | undefined) => {
    const parsed = numeric(canonicalAddress(address || ""));
    return !!parsed && ranges.some(range => range.family === parsed.family
      && masked(parsed.value, range.family, range.prefix) === range.network);
  };
}
/** Whether an address is in Cloudflare's published ranges, whatever TRUSTED_PROXIES lists. */
export const isCloudflareAddress = matcher(cloudflareRanges.map(range => parseRange(range)!));
/** Whether an address is Cloudflare's Workers egress (see cloudflareWorkerRanges). */
export const isCloudflareWorkerAddress = matcher(cloudflareWorkerRanges.map(range => parseRange(range)!));

let cached: { value: string; parsed: TrustedProxies | null } | undefined;
/** TRUSTED_PROXIES from the environment, parsed once per distinct value. */
export function trustedProxiesFromEnv(value = process.env.TRUSTED_PROXIES || ""): TrustedProxies | null {
  if (cached?.value !== value) cached = { value, parsed: parseTrustedProxies(value) };
  return cached.parsed;
}
