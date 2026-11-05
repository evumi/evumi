import type {
  CardName,
  CardResult,
  DimensionReport,
  HostClient,
  HostState,
  OverviewCard,
  ReportClient,
  SessionClient,
  SiteSummary,
} from "@evumi/analytics-react";

const site: SiteSummary = { id: "site_demo", domain: "example.com", timezone: "UTC", goals: [], features: {} };

const days = Array.from({ length: 30 }, (_, index) => {
  const visitors = 80 + ((index * 37) % 60);
  return {
    date: new Date(Date.UTC(2026, 9, index + 5)).toISOString().slice(0, 10),
    visitors,
    pageviews: visitors * 2,
    visits: Math.round(visitors * 1.2),
    viewsPerVisit: 1.7,
    bounceRate: 40 + (index % 7),
    visitDuration: 95,
  };
});

const overview: OverviewCard = {
  visitors: days.reduce((sum, day) => sum + day.visitors, 0),
  visits: days.reduce((sum, day) => sum + day.visits, 0),
  pageviews: days.reduce((sum, day) => sum + day.pageviews, 0),
  events: 412,
  bounceRate: 43.2,
  visitDuration: 128,
  rawOnly: false,
  series: days,
  firstEvent: null,
  watermark: null,
};

const breakdowns: Partial<Record<string, DimensionReport>> = {
  "breakdown/page": {
    rows: [
      { name: "/pricing", visitors: 1100, events: 1500, pageviews: 1500 },
      { name: "/", visitors: 980, events: 1300, pageviews: 1300 },
    ],
    totalVisitors: 2710,
    hasMore: false,
    dimension: "page",
  },
  "breakdown/channel": {
    rows: [
      { name: "Organic Search", visitors: 1480, events: 2100, pageviews: 2100 },
      { name: "Direct", visitors: 920, events: 1200, pageviews: 1200 },
      { name: "Referral", visitors: 310, events: 340, pageviews: 340 },
    ],
    totalVisitors: 2710,
    hasMore: false,
    dimension: "channel",
  },
  "breakdown/country": {
    rows: [{ name: "United States", visitors: 1200, events: 1600, pageviews: 1600 }],
    totalVisitors: 2710,
    hasMore: false,
    dimension: "country",
  },
  "breakdown/browser": {
    rows: [{ name: "Chrome", visitors: 1900, events: 2500, pageviews: 2500 }],
    totalVisitors: 2710,
    hasMore: false,
    dimension: "browser",
  },
};

function answer(card: CardName): CardResult<CardName> {
  if (card === "overview") return overview;
  const report = breakdowns[card];
  if (report) return report;
  throw new Error(`fixture has no data for ${card}`);
}

const query = (async (card: CardName) => answer(card)) as ReportClient["query"];

export function sessionFixture(): SessionClient {
  return { kind: "session", query, site: async () => site };
}

export type HostFixtureStatus = HostState["status"];

const providers = [
  { id: "evumi-cloud", name: "Evumi Cloud", url: "https://cloud.evumi.example", kind: "managed" as const, trusted: true, recommended: true },
  { id: "self-hosted", name: "Self-hosted Evumi", url: "https://evumi.acme.example", kind: "external" as const, trusted: true, recommended: false },
];

export function hostState(status: HostFixtureStatus): HostState {
  const base: HostState = {
    contract: 1,
    status,
    dataDomain: "example.com",
    providers: [],
    connection: null,
    binding: null,
    sites: [],
    discovery: { status: "unknown", candidates: [], checkedAt: null },
    capabilities: { customProvider: true, manage: true, discover: false, enableCollection: false },
    collection: null,
    problem: null,
  };
  if (status === "ready") return { ...base, binding: { site: { id: site.id, domain: site.domain, timezone: site.timezone } } };
  if (status === "needs_connection") return { ...base, providers };
  if (status === "needs_site") {
    return {
      ...base,
      connection: { id: "conn_demo", providerId: "evumi-cloud", team: { id: "team_demo", name: "Demo" }, scopes: ["reports:read"], status: "active" },
      sites: [{ id: site.id, domain: site.domain, timezone: site.timezone, match: "exact", dataStatus: "receiving" }],
    };
  }
  if (status === "reauth_required") {
    return {
      ...base,
      connection: { id: "conn_demo", providerId: "evumi-cloud", team: { id: "team_demo", name: "Demo" }, scopes: ["reports:read"], status: "reauth_required" },
    };
  }
  return base;
}

/** Host fixture whose connect redirects back to the same page with the chosen status applied. */
export function hostFixture(status: HostFixtureStatus): HostClient {
  const state = hostState(status);
  return {
    kind: "host",
    query,
    site: async () => site,
    state: async () => state,
    connect: async () => ({ authorizeUrl: `${window.location.pathname}?fixture=ready` }),
    bind: async () => hostState("ready"),
    unbind: async () => hostState("needs_connection"),
    discover: async () => state,
  };
}
