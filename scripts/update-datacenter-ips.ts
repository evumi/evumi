// Regenerates apps/server/src/data/datacenter-ipv{4,6}.txt from X4BNet lists_vpn (MIT): ASNs of
// data centers and VPN providers, i.e. networks that are not eyeball networks. Hosted Plausible
// drops such traffic as dc_ip; CE has no bundled list.
// iCloud Private Relay egress (Apple's published list) is written alongside as an exemption: those
// are real Safari users behind CDN-operated relays that the ASN list would otherwise drop.
// Usage: bun scripts/update-datacenter-ips.ts
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { resolve } from "node:path";

const commit = "e3562ba05b5f5e770aacda0bb8fc1af587c55532";
// Review upstream changes before changing the pinned commit or digests.
const files = {
  "ipv4.txt": "18833dbe28b6a820231d4b88259ec5904ebc00f14867ffeaea64e1eb15bde991",
  "ipv6.txt": "fb1c6e465fed11612a620e54810891d877ba65d71b4d049759511a5d4273b7fc",
} as const;
for (const [file, checksum] of Object.entries(files)) {
  const text = await (await fetch(`https://raw.githubusercontent.com/X4BNet/lists_vpn/${commit}/output/datacenter/${file}`)).text();
  const digest = createHash("sha256").update(text).digest("hex");
  if (digest !== checksum) throw new Error(`Datacenter ${file} checksum changed: ${digest}`);
  await Bun.write(resolve(import.meta.dir, `../apps/server/src/data/datacenter-${file}`), text);
}

// Apple republishes egress ranges continuously, so no digest is pinned; review the diff of the
// merged output instead. Merging per-city blocks keeps the bundled list small.
const relay = await (await fetch("https://mask-api.icloud.com/egress-ip-ranges.csv")).text();
const value = (address: string, family: number) => {
  if (family === 4) return address.split(".").reduce((v, part) => (v << 8n) | BigInt(part), 0n);
  const [head, tail = ""] = address.split("::"), words = (p: string) => (p ? p.split(":") : []);
  const groups = address.includes("::") ? [...words(head!), ...Array(8 - words(head!).length - words(tail).length).fill("0"), ...words(tail)] : words(address);
  return groups.reduce((v, group) => (v << 16n) | BigInt(parseInt(group, 16)), 0n);
};
const format = (number: bigint, family: number) => family === 4
  ? [24n, 16n, 8n, 0n].map(shift => String((number >> shift) & 255n)).join(".")
  : Array.from({ length: 8 }, (_, i) => ((number >> BigInt(112 - 16 * i)) & 0xffffn).toString(16)).join(":").replace(/(^|:)0(:0)+(:|$)/, "::");
const output: string[] = [`# iCloud Private Relay egress, merged from https://mask-api.icloud.com/egress-ip-ranges.csv (${new Date().toISOString().slice(0, 10)}, sha256 ${createHash("sha256").update(relay).digest("hex")})`];
for (const family of [4, 6]) {
  const bits = family === 4 ? 32 : 128;
  const ranges = relay.split("\n").map(line => line.split(",")[0]!.trim()).filter(cidr => isIP(cidr.split("/")[0]!) === family).map(cidr => {
    const [address, prefix] = cidr.split("/"), host = BigInt(bits - Number(prefix ?? bits));
    const start = (value(address!, family) >> host) << host;
    return [start, start + (1n << host) - 1n] as [bigint, bigint];
  }).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const merged: [bigint, bigint][] = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && range[0] <= last[1] + 1n) { if (range[1] > last[1]) last[1] = range[1]; } else merged.push([...range]);
  }
  for (const [start, end] of merged) for (let current = start; current <= end;) {
    let size = 0n;
    while (size < BigInt(bits) && (current & ((1n << (size + 1n)) - 1n)) === 0n && current + (1n << (size + 1n)) - 1n <= end) size++;
    output.push(`${format(current, family)}/${BigInt(bits) - size}`);
    current += 1n << size;
  }
}
await Bun.write(resolve(import.meta.dir, "../apps/server/src/data/private-relay-egress.txt"), output.join("\n") + "\n");
console.log(`Wrote datacenter ranges from X4BNet/lists_vpn ${commit} and ${output.length - 1} Private Relay CIDRs`);
