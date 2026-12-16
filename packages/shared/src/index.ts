import type { HistoryCoverage } from './history';
export * from './history';
import { validFilters, type ReportFilter } from "./reports";
export * from "./reports";
export * from "./segments";
export * from "./annotations";
export * from "./funnels";
export * from "./settings";
export * from "./goals";
export * from "./revenue";
export * from "./payments";
export * from "./retention";
export * from "./retention-cohorts";
export * from "./public-sharing";
export * from "./share-links";
export * from "./team-slug";
import type { PublicSettings } from "./public-sharing";
import { validGoal } from "./goals";
import { validExchangeRates, validOptionalCurrency, type ReportingRevenueTotal, type RevenueCurrencyTotal } from "./revenue";
export type TeamRole = "owner" | "admin" | "editor" | "viewer" | "guest";
export type Site = {
	id: string;
	name?: string;
	teamId: string;
	domain: string;
	timezone: string;
	createdAt: number;
	canEdit?: boolean;
	canManage?: boolean;
	isPublic?: boolean;
  isListed?: boolean;
	isDemo?: boolean;
  publicAccess?: boolean;
  publicSettings?: PublicSettings;
  routeKey?: string;
  publicPath?: string;
};
export type Properties = Record<string, string>;
export type EventInput = {
  deliveryId?: string;
  queueTime?: number;
  browserId?: string;
  referralSource?: string;
	name: string;
	domains: string[];
	hostname: string;
	pathname: string;
	referrer: string;
	props: Properties;
	interactive: boolean;
	scrollDepth: number | null;
	engagementTime: number;
	trackerVersion: number;
	utmSource: string;
	utmMedium: string;
	utmCampaign: string;
	utmContent: string;
	utmTerm: string;
	revenue: { amount: string; currency: string } | null;
};
/** Transport contains normalized dimensions and anonymous IDs, never raw IP/UA. */
export type Receipt = Omit<EventInput, "domains" | "browserId" | "referralSource" | "deliveryId" | "queueTime"> & {
	id: string;
	sequence: string;
	receivedAt: number;
	teamId: string;
	siteId: string;
	visitorId: string;
	previousVisitorId: string;
  /** Matching an already ingested session after a retry crosses UTC midnight. */
  followingVisitorId?: string;
  /**
   * Payment webhooks only: marks server-side provider revenue receipts so analytics attaches or
   * inherits acquisition without misclassifying human traffic whose utm_source happens to match
   * UNATTRIBUTED_PAYMENT_SOURCE.
   */
  paymentWebhook?: boolean;
  /**
   * Payment webhooks only: the visit that started checkout (anonymous visitor hashes and the time
   * they were observed). When that visit is no longer active, the payment inherits its acquisition.
   */
  origin?: { at: number; visitorIds: string[] };
	browser: string;
	os: string;
	device: string;
	country: string;
	region?: string;
	regionCode?: string;
	cityGeonameId?: number;
	browserVersion?: string;
	osVersion?: string;
	city?: string;
	latitude?: number;
	longitude?: number;
	source: string;
};
export type QueueEvent = { teamId: string; siteId: string };
export type QueueBatch<T extends QueueEvent = Receipt> = { id: string; teamId: string; events: T[] };
export type IngestBatch = QueueBatch<Receipt>;
export * from "./bots";
export type ReportRequest = {
	includeImported?: boolean;
	teamId: string;
	siteId: string;
	start: number;
	end: number;
	timezone: string;
	interval?: "minute" | "hour" | "day" | "month";
	filters?: ReportFilter[];
	/** Resolved by the authenticated server, never trusted from a public request. */
	goalDefinitions?: GoalDefinition[];
	/** Resolved by the authenticated server from site preferences for currency conversion. */
	reportingCurrency?: string;
	exchangeRates?: Record<string, number>;
};
export type Breakdown = {
	name: string;
	visitors: number | null;
	pageviews: number | null;
	events: number | null;
	revenue?: RevenueCurrencyTotal[];
	reportingRevenue?: ReportingRevenueTotal;
};
export type GoalDefinition = {
	customProps?: Record<string,string>;
	scrollThreshold?: number;
	currency?: string;
	id: string;
	name: string;
	kind: "event" | "page";
	value: string;
};
export type GoalReport = GoalDefinition & {
	history?: HistoryCoverage;
	visitors: number | null;
	events: number | null;
	rate: number | null;
	revenue?: RevenueCurrencyTotal[];
	reportingRevenue?: ReportingRevenueTotal;
};
export type SiteSummary = {
	visitors: number;
	previousVisitors: number;
	currentVisitors: number | null;
	hours: { hour: string; visitors: number }[];
};
export type Overview = {
  /** Set when imported daily totals require a coarser chart than requested. */
  seriesInterval?: 'day';
  breakdownHistory?: {pages:HistoryCoverage;sources:HistoryCoverage;eventNames:HistoryCoverage};
	history?: HistoryCoverage;
	visitors: number | null;
	pageviews: number | null;
	events: number | null;
	visits: number | null;
	bounceRate: number | null;
	visitDuration: number | null;
	revenue?: RevenueCurrencyTotal[];
	reportingRevenue?: ReportingRevenueTotal;
	series: {
		date: string;
		visitors: number | null;
		pageviews: number | null;
		visits: number | null;
		viewsPerVisit: number | null;
		bounceRate: number | null;
		visitDuration: number | null;
	}[];
	firstEvent: number | null;
	pages: Breakdown[];
	sources: Breakdown[];
	eventNames: Breakdown[];
	watermark: number | null;
	rawOnly: boolean;
};
/** Metrics and trend for the overview card, without unrelated rankings. */
export type OverviewCard = Omit<Overview, 'pages' | 'sources' | 'eventNames' | 'breakdownHistory'>;
/** Metric comparisons do not need trends or the site's full-history timestamps. */
export type OverviewMetrics = Pick<OverviewCard, 'visitors' | 'visits' | 'pageviews' | 'events' | 'bounceRate' | 'visitDuration' | 'revenue' | 'reportingRevenue' | 'history' | 'rawOnly'>;
export class HttpError extends Error {
	constructor(
		public status: number,
		message: string,
		public code = "request_error",
	) {
		super(message);
	}
}
export function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new HttpError(400, "Expected an object");
	return value as Record<string, unknown>;
}
export function string(value: unknown, name: string, max = 200): string {
	if (typeof value !== "string" || !value.trim() || value.length > max)
		throw new HttpError(400, `Invalid ${name}`);
	return value.trim();
}
export function validTimezone(value: unknown): string {
	const tz = string(value, "timezone", 100);
	try {
		new Intl.DateTimeFormat("en", { timeZone: tz }).format();
	} catch {
		throw new HttpError(400, "Invalid timezone");
	}
	return tz;
}
export function normalizeDomain(value: string): string {
	return value
		.trim()
		.toLowerCase()
		.replace(/^www\./, "");
}
export function config() {
	const secret = (key: string) => {
		const value = process.env[key];
		if (!value || value.length < 32)
			throw new Error(`${key} must contain at least 32 characters`);
		return value;
	};
	return {
		appUrl: process.env.APP_URL || "http://localhost:8787",
		port: Number(process.env.PORT || 8787),
		sqlitePath: process.env.SQLITE_PATH || "./data/control.sqlite",
		redisUrl: process.env.REDIS_URL || "redis://localhost:6379/0",
		analyticsUrl: process.env.ANALYTICS_URL || "http://localhost:8788",
		analyticsPort: Number(process.env.ANALYTICS_PORT || 8788),
		dataDir: process.env.DUCKDB_DATA_DIR || process.env.ANALYTICS_DATA_DIR || "./data/analytics",
		importsDir: process.env.IMPORTS_DATA_DIR || "./data/imports",
		authSecret: secret("BETTER_AUTH_SECRET"),
		internalSecret: secret("INTERNAL_API_SECRET"),
		trustProxy: process.env.TRUST_PROXY === "true",
		allowSignup: process.env.ALLOW_SIGNUP === "true",
	};
}
export function validateReport(input: unknown): ReportRequest {
	const v = object(input);
 if(v.includeImported !== undefined && typeof v.includeImported !== "boolean") throw new HttpError(400,"Invalid includeImported");
	const start = Number(v.start),
		end = Number(v.end);
	if (
		!Number.isSafeInteger(start) ||
		!Number.isSafeInteger(end) ||
		start < 0 ||
		end <= start ||
		end - start > 100 * 366 * 86400000
	) {
		throw new HttpError(
			400,
			"Date range must be a positive interval of at most 100 years",
		);
	}
	if (
		v.interval !== undefined &&
		!["minute", "hour", "day", "month"].includes(String(v.interval))
	)
		throw new HttpError(400, "Invalid interval");
	const unit = v.interval === 'minute' ? 60000 : v.interval === 'hour' ? 3600000 : v.interval === 'month' ? 28*86400000 : 86400000;
 if (v.interval && (end-start)/unit > 5000) throw new HttpError(422, 'Choose a coarser chart interval for this date range');
	const reportingCurrency = validOptionalCurrency(v.reportingCurrency, "reportingCurrency");
	const exchangeRates = v.exchangeRates === undefined ? undefined : validExchangeRates(v.exchangeRates, reportingCurrency);
	return {
		interval: v.interval as ReportRequest["interval"],
 includeImported: v.includeImported !== false,
		teamId: string(v.teamId, "teamId"),
		siteId: string(v.siteId, "siteId"),
		start,
		end,
		timezone: validTimezone(v.timezone),
		filters: validFilters(v.filters),
		...(v.goalDefinitions === undefined ? {} : {goalDefinitions: validGoalDefinitions(v.goalDefinitions)}),
		...(reportingCurrency !== undefined ? { reportingCurrency } : {}),
		...(exchangeRates && Object.keys(exchangeRates).length ? { exchangeRates } : {}),
	};
}
export * from './details';

export function validGoalDefinitions(value:unknown):GoalDefinition[] {
  if(!Array.isArray(value)||value.length>1000)throw new HttpError(400,'Invalid goal definitions');
  return value.map(g=>({...validGoal(g),id:string(object(g).id,'goal id')}));
}

export * from './stats';
export * from './stats-v1';
export * from './api-reference';
export * from './report-cards';
export * from './web-vitals';
export * from './errors';

export * from './avatar';
export * from './hours';
export * from "./notifications";
export * from "./anomaly";
export * from "./boards";
export * from "./http-server";
