export type Dimension =
  | "source"
  | "channel"
  | "utm_source"
  | "utm_medium"
  | "utm_campaign"
  | "utm_content"
  | "utm_term"
  | "page"
  | "entry_page"
  | "exit_page"
  | "hostname"
  | "browser"
  | "os"
  | "device"
  | "country"
  | "region"
  | "city"
  | "event";

export type ReportInterval = "minute" | "hour" | "day" | "month";

export type DetailSort = "name" | "visitors" | "visits" | "events" | "pageviews" | "bounceRate" | "visitDuration";

export type ReportFilter = {
  dimension: Dimension;
  operator: "is" | "is_not" | "contains" | "does_not_contain" | "is_set" | "is_not_set";
  values: string[];
};

/** Request body for every report card. UTC milliseconds; `end` is exclusive. */
export type ReportScope = {
  start: number;
  end: number;
  interval?: ReportInterval;
  includeImported?: boolean;
  filters?: ReportFilter[];
  limit?: number;
  offset?: number;
  search?: string;
  sort?: DetailSort;
  direction?: "asc" | "desc";
};

export type HistoryCoverage = { from?: number; to?: number; [key: string]: unknown };

export type OverviewMetrics = {
  visitors: number | null;
  visits: number | null;
  pageviews: number | null;
  events: number | null;
  bounceRate: number | null;
  visitDuration: number | null;
  history?: HistoryCoverage;
  rawOnly: boolean;
};

export type OverviewSeriesPoint = {
  date: string;
  visitors: number | null;
  pageviews: number | null;
  visits: number | null;
  viewsPerVisit: number | null;
  bounceRate: number | null;
  visitDuration: number | null;
};

export type OverviewCard = OverviewMetrics & {
  seriesInterval?: "day";
  series: OverviewSeriesPoint[];
  firstEvent: number | null;
  watermark: number | null;
};

export type BreakdownRow = {
  name: string;
  missing?: boolean;
  visitors: number | null;
  events: number | null;
  pageviews: number | null;
  bounceRate?: number | null;
  visitDuration?: number | null;
};

export type DimensionReport = {
  history?: HistoryCoverage;
  rows: BreakdownRow[];
  totalVisitors: number | null;
  hasMore: boolean;
  dimension: string;
};

export type SiteSummary = {
  id: string;
  domain: string;
  timezone: string;
  goals: { id: string; name: string }[];
  features: Record<string, boolean>;
};

export type CardName = "overview" | "metrics" | `breakdown/${Dimension}`;

export type CardResult<C extends CardName> = C extends "overview"
  ? OverviewCard
  : C extends "metrics"
    ? OverviewMetrics
    : C extends `breakdown/${string}`
      ? DimensionReport
      : unknown;

export type QueryOptions = { signal: AbortSignal };

export interface ReportClient {
  readonly kind: "session" | "host";
  query<C extends CardName>(card: C, scope: ReportScope, options: QueryOptions): Promise<CardResult<C>>;
  site(options?: Partial<QueryOptions>): Promise<SiteSummary>;
}

export type ProblemDetail = { code: string; message: string };

export type Provider = {
  id: string;
  name: string;
  url: string;
  kind: "managed" | "external" | "discovered";
  trusted: boolean;
  recommended: boolean;
  reason?: "only_one" | "existing_binding" | "discovered_on_site" | "managed_in_org";
};

export type Connection = {
  id: string;
  providerId: string;
  team: { id: string; name: string };
  scopes: string[];
  status: "active" | "reauth_required";
};

export type Binding = { site: { id: string; domain: string; timezone: string } };

export type SiteOption = {
  id: string;
  domain: string;
  timezone: string;
  match: "exact" | "alias" | "parent" | null;
  dataStatus: "receiving" | "stale" | "empty";
};

export type Discovery = {
  status: "unknown" | "discovered" | "authorized" | "receiving";
  candidates: { url: string; dataDomain: string | null; source: "script_tag" | "managed_site_match" }[];
  checkedAt: string | null;
};

export type HostState = {
  contract: 1;
  status: "ready" | "needs_connection" | "needs_site" | "reauth_required" | "provider_unavailable";
  dataDomain: string | null;
  providers: Provider[];
  connection: Connection | null;
  binding: Binding | null;
  sites: SiteOption[];
  discovery: Discovery;
  capabilities: {
    customProvider: boolean;
    manage: boolean;
    discover: boolean;
    enableCollection: boolean;
  };
  collection: null | {
    mode: "off" | "self" | "host";
    state: "idle" | "pending" | "active" | "failed";
    problem: ProblemDetail | null;
  };
  problem: ProblemDetail | null;
};

export type ConnectRequest =
  | { providerId: string; scopes?: Scope[]; returnTo: string }
  | { url: string; scopes?: Scope[]; returnTo: string };

export type Scope = "reports:read" | "sites:write";

export interface HostClient extends ReportClient {
  readonly kind: "host";
  state(options?: Partial<QueryOptions>): Promise<HostState>;
  connect(request: ConnectRequest, options?: Partial<QueryOptions>): Promise<{ authorizeUrl: string }>;
  bind(request: { siteId: string; connectionId?: string }, options?: Partial<QueryOptions>): Promise<HostState>;
  unbind(options?: Partial<QueryOptions>): Promise<HostState>;
  discover(options?: Partial<QueryOptions>): Promise<HostState>;
}

export interface SessionClient extends ReportClient {
  readonly kind: "session";
}

export type EvumiClient = HostClient | SessionClient;
