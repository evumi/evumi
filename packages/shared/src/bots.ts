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
};
export type BotReport = {
  total: number;
  events: number;
  hasMore: boolean;
  rows: (Omit<BotReceipt, "id" | "teamId" | "siteId" | "receivedAt"> & {
    events: number;
    lastSeen: number;
  })[];
};
