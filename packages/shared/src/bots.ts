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
  /** Server-side crawl record (POST /api/v1/crawls): the page a crawler fetched, never a visit. */
  crawl?: CrawlFacts;
};
/** What an AI crawler is for. Operators publish this per bot; "other" covers unknown or mixed use. */
export const CRAWL_PURPOSES = ["training", "search", "assistant", "other"] as const;
export type CrawlPurpose = (typeof CRAWL_PURPOSES)[number];
export type CrawlFacts = {
  status: number;
  /** Response size, when the sender knows it. */
  bytes: number | null;
  purpose: CrawlPurpose;
  /** The company behind the crawler, for example "OpenAI". */
  operator: string;
  /** The client address was inside the operator's published ranges. Otherwise only the User-Agent claimed it. */
  verified: boolean;
};
export type CrawlReport = {
  /** Retained crawl records in the range (30 days at most). */
  requests: number;
  verified: number;
  /** hour: bucket is epoch milliseconds; day: bucket is a YYYY-MM-DD date in the site timezone. */
  interval: "hour" | "day";
  series: { bucket: string; operator: string; requests: number }[];
  bots: { bot: string; operator: string; purpose: CrawlPurpose; requests: number; verified: number }[];
  pages: { hostname: string; pathname: string; requests: number; bots: number; lastSeen: number }[];
  statuses: { status: number; requests: number }[];
};
export type BotReport = {
  total: number;
  events: number;
  /** Rows recorded only for comparison: isbot matched, Plausible's rule did not. */
  counted: number;
  hasMore: boolean;
  rows: (Omit<BotReceipt, "id" | "teamId" | "siteId" | "receivedAt" | "detector" | "crawl"> & {
    /** "" when the row was recorded without a detector (earlier release). */
    detector: BotDetector | "";
    events: number;
    lastSeen: number;
  })[];
};
