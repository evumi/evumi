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
  category: "crawler" | "preview" | "automation" | "blocked_network";
  /** both/plausible: dropped by the Plausible-equivalent rule (and isbot, or not);
   *  isbot: counted as human, but the previous isbot rule would have dropped it. */
  detector: "both" | "plausible" | "isbot" | "blocklist";
};
export type BotReport = {
  total: number;
  events: number;
  /** Rows recorded only for comparison: isbot matched, Plausible's rule did not. */
  counted: number;
  hasMore: boolean;
  rows: (Omit<BotReceipt, "id" | "teamId" | "siteId" | "receivedAt"> & {
    events: number;
    lastSeen: number;
  })[];
};
