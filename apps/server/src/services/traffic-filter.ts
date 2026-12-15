import { BlockList, isIP } from "node:net";
import { readFileSync, statSync } from "node:fs";
import spamDomains from "../data/referrer-spam.json";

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
  const ranges: Record<4 | 6, [bigint, bigint][]> = { 4: [], 6: [] };
  for (let index = 0; index < lines.length; index++) {
    if (index % 2000 === 1999) await pause();
    const line = lines[index]!.split("#")[0]!.trim();
    if (!line) continue;
    const [address, prefix, ...extra] = line.split("/");
    const family = isIP(address!) as 0 | 4 | 6;
    const bits = family === 4 ? 32 : 128;
    if (!family || extra.length || (prefix !== undefined && (!/^\d+$/.test(prefix) || Number(prefix) > bits)))
      throw new Error(`Invalid ${source} entry at line ${index + 1}`);
    const host = BigInt(bits - Number(prefix ?? bits));
    const start = (addressValue(address!, family) >> host) << host;
    ranges[family].push([start, start + (1n << host) - 1n]);
  }
  for (const family of [4, 6] as const) {
    const merged: [bigint, bigint][] = [], list = ranges[family];
    // The bundled lists are already in address order; sort only input that is not.
    if (list.some((range, i) => i > 0 && before(list[i - 1]!, range) > 0)) list.sort(before);
    await pause();
    for (const range of list) {
      const previous = merged.at(-1);
      if (previous && range[0] <= previous[1] + 1n) { if (range[1] > previous[1]) previous[1] = range[1]; }
      else merged.push(range);
    }
    ranges[family] = merged;
  }
  return (address: string) => {
    const family = isIP(address) as 0 | 4 | 6;
    if (!family) return false;
    const value = addressValue(address, family), list = ranges[family];
    let low = 0, high = list.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1, [start, end] = list[middle]!;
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
  return {
    blocked(ip: string) {
      if (!hasBlocklist) return false;
      const normalized = normalize(ip), family = isIP(normalized);
      return !!family && blocks.check(normalized, family === 4 ? "ipv4" : "ipv6");
    },
    async datacenter(ip: string) {
      const normalized = normalize(ip);
      if (!isIP(normalized)) return false;
      datacenters ??= datacenterNetworks();
      return (await datacenters)(normalized);
    },
  };
}
