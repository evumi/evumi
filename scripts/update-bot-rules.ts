// Regenerates apps/server/src/data/matomo-bots.json from the Matomo device-detector
// release that Plausible CE v3.2.1 loads through its UAInspector fork.
// Usage: bun scripts/update-bot-rules.ts
import { createHash } from "node:crypto";
import { resolve } from "node:path";

const release = "6.3.2";
const base = `https://raw.githubusercontent.com/matomo-org/device-detector/${release}/regexes`;
// Review upstream changes before changing a pinned digest.
const files = {
  "bots.yml": "d6e10df35aa6d6c23d3868b0a7f34b1458b8c0788c5252a8d91fab63966811f7",
  "client/feed_readers.yml": "f143e7f871598e5f040924f8e742380b967e7932992d1aca1e54fc10ce60d2c9",
  "client/mobile_apps.yml": "2980c0fb7a6e0daf88b2d95b32fe6dad3506cb7eddf0fd486ab8e9946fbf0287",
  "client/mediaplayers.yml": "9259a72b416a88f8367573be5fc830f782c9300d5328e18abb662b5848757590",
  "client/pim.yml": "d5dc447c6e74f9efeab3b5b4db01228931271e4d10c827cea4cc2a2582aeb123",
  "client/browsers.yml": "5286a6dd84a3cbce493776182ffbb1148fdd00bfef3f79aba764ac531fdfd397",
} as const;
type Entry = { regex: string; name: string; category?: string };
async function load(file: keyof typeof files): Promise<Entry[]> {
  const text = await (await fetch(`${base}/${file}`)).text();
  const digest = createHash("sha256").update(text).digest("hex");
  if (digest !== files[file]) throw new Error(`Matomo ${file} checksum changed: ${digest}`);
  return Bun.YAML.parse(text) as Entry[];
}
const bots = await load("bots.yml");
const browsers = await load("client/browsers.yml");
const headless = browsers.findIndex((b) => b.name === "Headless Chrome");
if (headless < 0) throw new Error("Headless Chrome browser rule not found");
// UAInspector reports the first client match across these lists, in this order.
const preceding = [
  ...(await load("client/feed_readers.yml")),
  ...(await load("client/mobile_apps.yml")),
  ...(await load("client/mediaplayers.yml")),
  ...(await load("client/pim.yml")),
  ...browsers.slice(0, headless),
].map((c) => c.regex);
const output = {
  source: `https://github.com/matomo-org/device-detector/tree/${release}/regexes`,
  release,
  files,
  bots: bots.map((b) => ({ regex: b.regex, name: b.name, category: b.category || "" })),
  headlessChrome: { regex: browsers[headless]!.regex, preceding },
};
const target = resolve(import.meta.dir, "../apps/server/src/data/matomo-bots.json");
await Bun.write(target, JSON.stringify(output) + "\n");
console.log(`Wrote ${bots.length} bot rules and ${preceding.length} preceding client rules to ${target}`);
