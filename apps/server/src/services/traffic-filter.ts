import { isbot, isbotPatterns } from "isbot";
import { BlockList, isIP } from "node:net";
import { readFileSync, statSync } from "node:fs";
import spamDomains from "../data/referrer-spam.json";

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

// isbot 5.2.2 matches these broad substrings in real Sogou, Toutiao and Alipay
// in-app browsers ("Sogou", " News" in NewsArticle, "|" in AlipayDefined).
const genericBotPatterns = new Set(["sogou", "(?:^|[^g])news(?!sapphire)", "\\|"]);
const humanAppToken = /\b(?:SogouMobileBrowser|SogouSearch|NewsArticle|AlipayClient)\/?/i;
/** A maintained UA list, not a missing-header heuristic. No raw UA/IP is retained. */
export function isKnownBot(userAgent: string): boolean {
  if (
    !userAgent ||
    /^(?:node(?:\.js)?|undici)(?:\/v?\d+(?:\.\d+)*)?$/i.test(userAgent)
  )
    return false;
  if (!isbot(userAgent)) return false;
  // An explicit app token only overrides the generic patterns, never a specific crawler match.
  return !(humanAppToken.test(userAgent) && isbotPatterns(userAgent).every((p) => genericBotPatterns.has(p)));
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
  }: {
    userAgent: string;
    referrer: string;
    ip: string;
  }): "bot" | "spam_referrer" | "blocked_ip" | null => {
    if (isKnownBot(userAgent)) return "bot";
    if (isSpamReferrer(referrer)) return "spam_referrer";
    const normalized = ip.replace(/^::ffff:/i, "");
    const family = isIP(normalized);
    if (family && blocks.check(normalized, family === 4 ? "ipv4" : "ipv6"))
      return "blocked_ip";
    return null;
  };
}

/** Only normalized, allowlisted labels leave the collector. Never store the raw UA. */
export function botLabel(ua: string): Pick<import('@evumi/shared').BotReceipt, 'bot' | 'category'> {
  for (const name of ['Googlebot','bingbot','GPTBot','ClaudeBot','ChatGPT-User','OAI-SearchBot','PerplexityBot','Applebot','Bytespider','YandexBot','Baiduspider']) {
    if (ua.toLowerCase().includes(name.toLowerCase())) return {bot:name, category:'crawler'};
  }
  for (const name of ['Slackbot','Twitterbot','facebookexternalhit','Discordbot','LinkedInBot','WhatsApp','TelegramBot']) {
    if (ua.toLowerCase().includes(name.toLowerCase())) return {bot:name, category:'preview'};
  }
  return {bot: /headless/i.test(ua) ? 'Headless browser' : /lighthouse/i.test(ua) ? 'Lighthouse' : 'Other automation', category:'automation'};
}
