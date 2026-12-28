import { BlockList, isIP } from "node:net";
import { randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import spamDomains from "../data/referrer-spam.json";

const DC_CACHE_LIMIT = 16_384;
const dcSaltA = randomBytes(8).readBigUInt64LE(0);
const dcSaltB = randomBytes(8).readBigUInt64LE(0);
function dcCacheKey(ip: string): string {
  return `${Bun.hash.wyhash(ip, dcSaltA).toString(36)}:${Bun.hash.wyhash(ip, dcSaltB).toString(36)}`;
}

/** Fast zero-BigInt IPv4 parser returning unsigned 32-bit integer (caller validated with `isIP(addr) === 4`). */
function parseIpv4Uint32(address: string): number {
  let acc = 0;
  let octet = 0;
  for (let i = 0; i < address.length; i++) {
    const code = address.charCodeAt(i);
    if (code === 46) {
      acc = ((acc << 8) | octet) >>> 0;
      octet = 0;
    } else {
      octet = octet * 10 + (code - 48);
    }
  }
  return ((acc << 8) | octet) >>> 0;
}

const spammers = new Set(spamDomains);
export function isSpamReferrerHost(hostname: string): boolean {
  let host = hostname.toLowerCase().replace(/\.$/, "");
  while (host.includes(".")) {
    if (spammers.has(host)) return true;
    host = host.slice(host.indexOf(".") + 1);
  }
  return false;
}
export function isSpamReferrer(referrer: string): boolean {
  if (!referrer) return false;
  try {
    return isSpamReferrerHost(new URL(referrer).hostname);
  } catch {
    /* Invalid referrers are not evidence of a robot. */
  }
  return false;
}

function addressValue(address: string, family: 4 | 6): bigint {
  if (family === 4) return address.split(".").reduce((value, part) => (value << 8n) | BigInt(part), 0n);
  const [head, tail = ""] = address.split("::");
  const words = (part: string) => (part ? part.split(":") : []);
  let groups = [...words(head!), ...words(tail)];
  const last = groups.at(-1);
  // An embedded IPv4 suffix (::ffff:192.0.2.1) occupies the final two groups.
  if (last?.includes(".")) {
    const v4 = Number(addressValue(last, 4));
    groups = [...groups.slice(0, -1), (v4 >>> 16).toString(16), (v4 & 0xffff).toString(16)];
  }
  const full = address.includes("::")
    ? [...words(head!), ...Array(8 - groups.length).fill("0"), ...groups.slice(words(head!).length)]
    : groups;
  return full.reduce((value, group) => (value << 16n) | BigInt(parseInt(group, 16)), 0n);
}
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const before = (a: [bigint, bigint], b: [bigint, bigint]) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
/**
 * Sorted, merged CIDR ranges with binary search; tens of thousands of networks per lookup. Parsing
 * yields to the event loop every 2,000 lines so building a large list never stalls intake.
 */
export async function cidrRanges(lines: string[], source: string) {
  const v4Raw: Array<[number, number]> = [];
  const v6Raw: Array<[bigint, bigint]> = [];
  for (let index = 0; index < lines.length; index++) {
    if (index % 2000 === 1999) await pause();
    const line = lines[index]!.split("#")[0]!.trim();
    if (!line) continue;
    const [address, prefix, ...extra] = line.split("/");
    const family = isIP(address!) as 0 | 4 | 6;
    const bits = family === 4 ? 32 : 128;
    if (!family || extra.length || (prefix !== undefined && (!/^\d+$/.test(prefix) || Number(prefix) > bits)))
      throw new Error(`Invalid ${source} entry at line ${index + 1}`);
    const prefixLen = Number(prefix ?? bits);
    if (family === 4) {
      const hostBits = 32 - prefixLen;
      const ip = parseIpv4Uint32(address!);
      const start = hostBits === 32 ? 0 : ((ip >>> hostBits) << hostBits) >>> 0;
      const end = hostBits === 32 ? 0xffffffff : (start + (2 ** hostBits - 1)) >>> 0;
      v4Raw.push([start, end]);
    } else {
      const host = BigInt(128 - prefixLen);
      const start = (addressValue(address!, 6) >> host) << host;
      v6Raw.push([start, start + (1n << host) - 1n]);
    }
  }
  // Sort & merge IPv4 into flat Uint32Array buffers (zero BigInt / zero GC on hot lookup path).
  if (v4Raw.some((r, i) => i > 0 && v4Raw[i - 1]![0] > r[0])) {
    v4Raw.sort((a, b) => a[0] - b[0]);
  }
  await pause();
  const v4Merged: Array<[number, number]> = [];
  for (const range of v4Raw) {
    const prev = v4Merged.at(-1);
    if (prev && range[0] <= prev[1] + 1) {
      if (range[1] > prev[1]) prev[1] = range[1];
    } else {
      v4Merged.push(range);
    }
  }
  const v4Starts = new Uint32Array(v4Merged.length);
  const v4Ends = new Uint32Array(v4Merged.length);
  for (let i = 0; i < v4Merged.length; i++) {
    v4Starts[i] = v4Merged[i]![0];
    v4Ends[i] = v4Merged[i]![1];
  }
  // Sort & merge IPv6 ranges.
  if (v6Raw.some((r, i) => i > 0 && before(v6Raw[i - 1]!, r) > 0)) {
    v6Raw.sort(before);
  }
  await pause();
  const v6Merged: Array<[bigint, bigint]> = [];
  for (const range of v6Raw) {
    const prev = v6Merged.at(-1);
    if (prev && range[0] <= prev[1] + 1n) {
      if (range[1] > prev[1]) prev[1] = range[1];
    } else {
      v6Merged.push(range);
    }
  }
  return (address: string) => {
    const family = isIP(address) as 0 | 4 | 6;
    if (!family) return false;
    if (family === 4) {
      const value = parseIpv4Uint32(address);
      let low = 0, high = v4Starts.length - 1;
      while (low <= high) {
        const middle = (low + high) >> 1;
        const start = v4Starts[middle]!;
        if (value < start) high = middle - 1;
        else if (value > v4Ends[middle]!) low = middle + 1;
        else return true;
      }
      return false;
    }
    const value = addressValue(address, 6);
    let low = 0, high = v6Merged.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1, [start, end] = v6Merged[middle]!;
      if (value < start) high = middle - 1;
      else if (value > end) low = middle + 1;
      else return true;
    }
    return false;
  };
}
const dataFile = async (name: string) =>
  (await Bun.file(new URL(`../data/${name}`, import.meta.url)).text()).split(/\r?\n/);

/** Bundled data-center networks (hosted Plausible's dc_ip), minus iCloud Private Relay egress. */
async function datacenterNetworks() {
  const inDatacenter = await cidrRanges([...await dataFile("datacenter-ipv4.txt"), ...await dataFile("datacenter-ipv6.txt")], "data-center list");
  // iCloud Private Relay egresses through CDN data centers but carries real Safari visitors.
  const inPrivateRelay = await cidrRanges(await dataFile("private-relay-egress.txt"), "Private Relay list");
  return (ip: string) => inDatacenter(ip) && !inPrivateRelay(ip);
}

/**
 * Optional operator-owned IP intelligence, plus the bundled data-center networks for sites that
 * exclude them. Loaded once, never fetched per event; the data-center list is built in the
 * background the first time a site needs it.
 */
export function createTrafficFilter(blocklistPath?: string) {
  let datacenters: Promise<(ip: string) => boolean> | undefined;
  const blocks = new BlockList();
  if (blocklistPath) {
    if (statSync(blocklistPath).size > 8 * 1024 * 1024)
      throw new Error("BOT_IP_BLOCKLIST_PATH exceeds 8 MiB");
    const lines = readFileSync(blocklistPath, "utf8").split(/\r?\n/);
    let count = 0;
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]!.split("#")[0]!.trim();
      if (!line) continue;
      if (++count > 100000)
        throw new Error("BOT_IP_BLOCKLIST_PATH exceeds 100000 entries");
      const [address, prefix, ...extra] = line.split("/");
      const family = isIP(address!);
      if (
        !family ||
        extra.length ||
        (prefix !== undefined &&
          (!/^\d+$/.test(prefix) || Number(prefix) > (family === 4 ? 32 : 128)))
      )
        throw new Error(`Invalid bot IP blocklist entry at line ${index + 1}`);
      const type = family === 4 ? "ipv4" : "ipv6";
      if (prefix === undefined) blocks.addAddress(address!, type);
      else blocks.addSubnet(address!, Number(prefix), type);
    }
  }
  // User-Agent rules run in the isolated classifier process (ua-classifier.ts), never here.
  const normalize = (ip: string) => ip.replace(/^::ffff:/i, "");
  const hasBlocklist = Boolean(blocklistPath);
  const dcCache = new Map<string, boolean>();
  return {
    blocked(ip: string) {
      if (!hasBlocklist) return false;
      const normalized = normalize(ip), family = isIP(normalized);
      return !!family && blocks.check(normalized, family === 4 ? "ipv4" : "ipv6");
    },
    async datacenter(ip: string) {
      const normalized = normalize(ip);
      if (!isIP(normalized)) return false;
      const key = dcCacheKey(normalized);
      const cached = dcCache.get(key);
      if (cached !== undefined) {
        dcCache.delete(key);
        dcCache.set(key, cached);
        return cached;
      }
      datacenters ??= datacenterNetworks();
      const matched = (await datacenters)(normalized);
      dcCache.set(key, matched);
      if (dcCache.size > DC_CACHE_LIMIT) dcCache.delete(dcCache.keys().next().value!);
      return matched;
    },
  };
}
