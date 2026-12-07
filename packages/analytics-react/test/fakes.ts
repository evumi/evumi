import type {
  CardName,
  CardResult,
  DimensionReport,
  HostClient,
  HostState,
  OverviewCard,
  ReportClient,
  SiteSummary,
} from "../src/types";

export const site: SiteSummary = {
  id: "site_1",
  domain: "example.com",
  timezone: "UTC",
  goals: [],
  features: {},
};

export const overview: OverviewCard = {
  visitors: 1234,
  visits: 1500,
  pageviews: 4200,
  events: 10,
  bounceRate: 42.5,
  visitDuration: 95,
  rawOnly: false,
  series: [
    { date: "2026-11-02", visitors: 10, pageviews: 20, visits: 12, viewsPerVisit: 2, bounceRate: 40, visitDuration: 90 },
    { date: "2026-11-03", visitors: 30, pageviews: 50, visits: 33, viewsPerVisit: 1.5, bounceRate: 45, visitDuration: 100 },
  ],
  firstEvent: null,
  watermark: null,
};

export const breakdown: DimensionReport = {
  rows: [{ name: "google.com", visitors: 600, events: 900, pageviews: 900 }],
  totalVisitors: 1200,
  hasMore: false,
  dimension: "source",
};

export function reportResult(card: CardName): CardResult<CardName> {
  if (card === "overview") return overview;
  if (card === "metrics") {
    return {
      visitors: overview.visitors,
      visits: overview.visits,
      pageviews: overview.pageviews,
      events: overview.events,
      bounceRate: overview.bounceRate,
      visitDuration: overview.visitDuration,
      rawOnly: overview.rawOnly,
    };
  }
  if (card.startsWith("breakdown/")) return breakdown;
  throw new Error(`unexpected card ${card}`);
}

export function hostState(overrides: Partial<HostState> = {}): HostState {
  return {
    contract: 1,
    status: "ready",
    dataDomain: "example.com",
    providers: [],
    connection: null,
    binding: { site: { id: "site_1", domain: "example.com", timezone: "UTC" } },
    sites: [],
    discovery: { status: "unknown", candidates: [], checkedAt: null },
    capabilities: { customProvider: false, manage: true, discover: false, enableCollection: false },
    collection: null,
    problem: null,
    ...overrides,
  };
}

export function fakeHost(state: HostState, overrides: Partial<HostClient> = {}): HostClient {
  const query = async (card: CardName) => reportResult(card);
  const client: HostClient = {
    kind: "host",
    query: query as HostClient["query"],
    site: async () => site,
    state: async () => state,
    connect: async () => ({ authorizeUrl: "https://evumi.example.test/authorize" }),
    bind: async () => hostState(),
    unbind: async () => hostState({ status: "needs_connection", binding: null }),
    discover: async () => state,
    ...overrides,
  };
  return client;
}

export function fakeSession(): ReportClient & { kind: "session" } {
  return {
    kind: "session",
    query: (async (card: CardName) => reportResult(card)) as ReportClient["query"],
    site: async () => site,
  };
}
