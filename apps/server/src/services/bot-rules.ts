import { isbot, isbotPattern } from "isbot";
import type { BotReceipt } from "@evumi/shared";
import aiBots from "../data/ai-bots.json";
import matomo from "../data/matomo-bots.json";

// Synchronous, unbounded regex work. Some Matomo rules backtrack super-linearly on
// hostile input (for example `.*Java.*outbrain`), so only the isolated classifier
// process (ua-classifier-process.ts) and tests may call these functions. The
// collector uses createAgentClassifier from ua-classifier.ts.

/** Longer User-Agents are not classified; see docs/collection-and-identity.md. */
export const AGENT_CLASSIFY_MAX_LENGTH = 1024;
// Curated AI crawlers and assistant fetchers. Every pattern is linear-time (no
// unbounded wildcards or nested quantifiers) and anchored on token boundaries so
// human in-app browsers (such as ChatGPT/1.x mobile WebViews) never false-positive.
const aiBoundaryBefore = "(?:^|[^A-Za-z0-9_-])";
const aiBoundaryAfter = "(?![A-Za-z0-9_-])";
const aiRule = (pattern: string) => new RegExp(`${aiBoundaryBefore}(?:${pattern})${aiBoundaryAfter}`, "i");
const aiBotRules = aiBots.bots.map((b) => ({ ...b, regex: aiRule(b.pattern) }));
const anyAiBot = aiRule(aiBots.bots.map((b) => `(?:${b.pattern})`).join("|"));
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
/** Curated linear-time match for modern AI crawlers and assistant fetchers. */
export function aiBot(userAgent: string): PlausibleBot | null {
  if (!userAgent || !anyAiBot.test(userAgent)) return null;
  const found = aiBotRules.find((b) => b.regex.test(userAgent));
  return found ? { name: found.name, category: "AI Crawler" } : null;
}
/** Operator and purpose of a curated AI crawler by the name `aiBot` reports. A table lookup: no regex runs. */
export function aiCrawlerInfo(name: string): { operator: string; purpose: "training" | "search" | "assistant" | "other" } | null {
  const found = aiBots.bots.find((b) => b.name === name);
  return found ? { operator: found.vendor, purpose: found.purpose as "training" | "search" | "assistant" | "other" } : null;
}
/** The Plausible CE decision, extended with modern AI crawlers. An empty User-Agent is not a bot. */
export function plausibleBot(userAgent: string): PlausibleBot | null {
  if (!userAgent) return null;
  const ai = aiBot(userAgent);
  if (ai) return ai;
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
/** Plausible + curated AI crawlers decide; isbot is evaluated only to expose where the two disagree. */
export function classifyAgent(userAgent: string): BotDecision {
  const plausible = plausibleBot(userAgent);
  // The previous Evumi rule: isbot, except bare Node/Undici runtime identifiers and OkHttp, the
  // stock HTTP client of Android apps (React Native's fetch included): a native app that left
  // the header unset is not a bot disagreement worth a diagnostic row per event.
  const legacy = !!userAgent && !/^(?:(?:node(?:\.js)?|undici)(?:\/v?\d+(?:\.\d+)*)?|okhttp\/\d+(?:\.\d+)*(?:-[0-9A-Za-z.]+)?)$/i.test(userAgent) && isbot(userAgent);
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
  if (category === "AI Crawler") return "ai_crawler";
  if (["Search bot", "Crawler", "Security search bot", "Search tools"].includes(category)) return "crawler";
  if (category === "Social Media Agent") return "preview";
  return "automation";
}
