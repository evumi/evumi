export type BotDetector = "both" | "plausible" | "isbot" | "blocklist";
export const BOT_CATEGORIES = [
  "ai_crawler",
  "crawler",
  "preview",
  "automation",
  "blocked_network",
] as const;
export type BotCategory = (typeof BOT_CATEGORIES)[number];
/** Diagnostic traffic has no visitor identity, session, revenue, properties, IP or raw UA. */
export type BotReceipt = {
  id: string;
  teamId: string;
  siteId: string;
  receivedAt: number;
  name: string;
  hostname: string;
  pathname: string;
  bot: string;
  category: BotCategory;
  /** both/plausible: dropped by the Plausible-equivalent rule (and isbot, or not);
   *  isbot: counted as human, but the previous isbot rule would have dropped it.
   *  Absent in queue messages from releases before detector tracking. */
  detector?: BotDetector;
};
export type BotReport = {
  total: number;
  events: number;
  /** Rows recorded only for comparison: isbot matched, Plausible's rule did not. */
  counted: number;
  hasMore: boolean;
  rows: (Omit<BotReceipt, "id" | "teamId" | "siteId" | "receivedAt" | "detector"> & {
    /** "" when the row was recorded without a detector (earlier release). */
    detector: BotDetector | "";
    events: number;
    lastSeen: number;
  })[];
};
