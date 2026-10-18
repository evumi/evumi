import { isbot, isbotPattern } from "isbot";
import type { BotReceipt } from "@evumi/shared";
import matomo from "../data/matomo-bots.json";

// Synchronous, unbounded regex work. Some Matomo rules backtrack super-linearly on
// hostile input (for example `.*Java.*outbrain`), so only the isolated classifier
// process (ua-classifier-process.ts) and tests may call these functions. The
// collector uses createAgentClassifier from ua-classifier.ts.

/** Longer User-Agents are not classified; see docs/collection-and-identity.md. */
export const AGENT_CLASSIFY_MAX_LENGTH = 1024;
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
