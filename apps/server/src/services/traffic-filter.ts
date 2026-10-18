import { isbot, isbotPattern } from "isbot";
import type { BotReceipt } from "@evumi/shared";
import { BlockList, isIP } from "node:net";
import { readFileSync, statSync } from "node:fs";
import spamDomains from "../data/referrer-spam.json";
import matomo from "../data/matomo-bots.json";

const spammers = new Set(spamDomains);
export function isSpamReferrer(referrer: string): boolean {
  if (!referrer) return false;
  try {
    let host = new URL(referrer).hostname.toLowerCase().replace(/\.$/, "");
    while (host.includes(".")) {
      if (spammers.has(host)) return true;
      host = host.slice(host.indexOf(".") + 1);
    }
  } catch {
    /* Invalid referrers are not evidence of a robot. */
  }
  return false;
}

// Plausible CE v3.2.1 drops an event when UAInspector (Matomo device-detector
// 6.3.2) returns a bot, or reports the client as Headless Chrome. Same prefix and
// case-insensitive matching as UAInspector.Util.Regex.build_regex.
const prefix = "(?:^|[^A-Z0-9_-]|[^A-Z0-9-]_|sprd-|MZ-)";
const rule = (regex: string) => new RegExp(`${prefix}(?:${regex})`, "i");
const botRules = matomo.bots.map((b) => ({ ...b, pattern: rule(b.regex) }));
// The rules contain no backreferences, so one alternation answers "any bot" quickly.
const anyBot = rule(matomo.bots.map((b) => `(?:${b.regex})`).join("|"));
const headlessChrome = rule(matomo.headlessChrome.regex);
const earlierClients = rule(matomo.headlessChrome.preceding.map((r) => `(?:${r})`).join("|"));
export type PlausibleBot = { name: string; category: string };
/** The Plausible CE decision. An empty User-Agent is not a bot there either. */
export function plausibleBot(userAgent: string): PlausibleBot | null {
  if (!userAgent) return null;
  if (anyBot.test(userAgent)) {
    const found = botRules.find((b) => b.pattern.test(userAgent))!;
    return { name: found.name, category: found.category };
  }
  // UAInspector names the first matching client; earlier clients win over Headless Chrome.
  if (headlessChrome.test(userAgent) && !earlierClients.test(userAgent))
    return { name: "Headless Chrome", category: "Headless browser" };
  return null;
}
export type BotDecision = {
  /** Plausible-equivalent decision: drop from human metrics. */
  bot: boolean;
  /** Which detectors matched, for diagnostics. */
  detector: BotReceipt["detector"] | null;
  label: Pick<BotReceipt, "bot" | "category"> | null;
};
/** Plausible decides; isbot is evaluated only to expose where the two disagree. */
export function classifyAgent(userAgent: string): BotDecision {
  const plausible = plausibleBot(userAgent);
  // The previous Evumi rule: isbot, except bare Node/Undici runtime identifiers.
  const legacy = !!userAgent && !/^(?:node(?:\.js)?|undici)(?:\/v?\d+(?:\.\d+)*)?$/i.test(userAgent) && isbot(userAgent);
  if (plausible)
    return { bot: true, detector: legacy ? "both" : "plausible", label: { bot: plausible.name.slice(0, 120), category: botCategory(plausible.category) } };
  if (legacy)
    // Library pattern text only, never User-Agent content.
    return { bot: false, detector: "isbot", label: { bot: `isbot: ${String(isbotPattern(userAgent) ?? "").slice(0, 112)}`, category: "automation" } };
  return { bot: false, detector: null, label: null };
}
export function isKnownBot(userAgent: string): boolean {
  return plausibleBot(userAgent) !== null;
}
function botCategory(category: string): BotReceipt["category"] {
  if (["Search bot", "Crawler", "Security search bot", "Search tools"].includes(category)) return "crawler";
  if (category === "Social Media Agent") return "preview";
  return "automation";
}

/** Optional operator-owned IP intelligence. Loaded once, never fetched per event. */
export function createTrafficFilter(blocklistPath?: string) {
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
  return ({
    userAgent,
    referrer,
    ip,
    bot,
  }: {
    userAgent: string;
    referrer: string;
    ip: string;
    /** Precomputed classifyAgent(userAgent).bot, to avoid matching twice. */
    bot?: boolean;
  }): "bot" | "spam_referrer" | "blocked_ip" | null => {
    if (bot ?? isKnownBot(userAgent)) return "bot";
    if (isSpamReferrer(referrer)) return "spam_referrer";
    const normalized = ip.replace(/^::ffff:/i, "");
    const family = isIP(normalized);
    if (family && blocks.check(normalized, family === 4 ? "ipv4" : "ipv6"))
      return "blocked_ip";
    return null;
  };
}
