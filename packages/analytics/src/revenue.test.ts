import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsStore } from "./index";
import { funnelResult, type JourneyEvent } from "./funnels";
import {
	aggregateRevenueBuckets,
	convertMilliunits,
	divideAndRoundMilliunits,
	goalRule,
	goalSignature,
	goalToFunnelStep,
	isIsoCurrency,
	milliunitsToNumber,
	parseDecimalToMilliunits,
	validCurrency,
	validExchangeRates,
	validFunnel,
	validGoal,
	type GoalDefinition,
	type Receipt,
	type ReportRequest,
} from "@evumi/shared";

const dirs: string[] = [];
const stores: AnalyticsStore[] = [];

afterEach(async () => {
	for (const s of stores.splice(0)) await s.close();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const scope = { teamId: "rev-team", siteId: "rev-site", timezone: "UTC" };
const at = Date.UTC(2026, 9, 1, 10, 0, 0);

function makeEvent(
	visitor: string,
	name: string,
	second: number,
	extra: Partial<Receipt> = {},
): Receipt {
	return {
		id: crypto.randomUUID(),
		sequence: String(second + 1),
		receivedAt: at + second * 1000,
		siteId: scope.siteId,
		teamId: scope.teamId,
		visitorId: visitor,
		previousVisitorId: "prev-" + visitor,
		name,
		hostname: "shop.test",
		pathname: "/pricing",
		referrer: "https://www.google.com/search",
		source: "Google",
		props: {},
		interactive: true,
		scrollDepth: null,
		engagementTime: 0,
		trackerVersion: 1,
		utmSource: "google",
		utmMedium: "cpc",
		utmCampaign: "fall_launch",
		utmContent: "",
		utmTerm: "",
		browser: "Chrome",
		os: "macOS",
		device: "Desktop",
		country: "US",
		revenue: null,
		...extra,
	};
}

async function openStore() {
	const dir = mkdtempSync(join(tmpdir(), "evumi-revenue-"));
	dirs.push(dir);
	const store = await AnalyticsStore.open(dir);
	stores.push(store);
	return store;
}

test("ISO 4217 currency validation, goal rules, and exact BigInt decimal arithmetic", () => {
	for (const code of ["USD", "EUR", "CNY", "GBP", "JPY", "SEK", "CAD"]) {
		expect(isIsoCurrency(code)).toBe(true);
		expect(validCurrency(code.toLowerCase())).toBe(code);
	}
	for (const bad of ["", "US", "USDD", "ZZZ", "123", "12A", "ABC"]) {
		expect(() => validCurrency(bad)).toThrow();
	}

	const gUsd = validGoal({
		name: "Purchase USD",
		kind: "event",
		value: "Purchase",
		currency: "usd",
		customProps: { plan: "pro" },
	});
	expect(gUsd.currency).toBe("USD");
	expect(goalRule(gUsd)).toEqual({ customProps: { plan: "pro" }, currency: "USD" });
	const gEur = validGoal({
		name: "Purchase EUR",
		kind: "event",
		value: "Purchase",
		currency: "EUR",
		customProps: { plan: "pro" },
	});
	expect(goalSignature(gUsd)).not.toBe(goalSignature(gEur));
	expect(goalToFunnelStep({ ...gUsd, id: "g1" }).currency).toBe("USD");
	expect(() =>
		validGoal({ name: "Page rev", kind: "page", value: "/thanks", currency: "USD" }),
	).toThrow();

	expect(validExchangeRates({ eur: 1.1, cny: 0.14, usd: 1 }, "USD")).toEqual({
		CNY: 0.14,
		EUR: 1.1,
	});
	expect(() => validExchangeRates({ USD: 1.5 }, "USD")).toThrow();
	expect(() => validExchangeRates({ EUR: -1 }, "USD")).toThrow();
	expect(() => validExchangeRates({ EUR: 0 }, "USD")).toThrow();
	expect(() => validExchangeRates({ ZZZ: 1.2 }, "USD")).toThrow();

	// Exact decimal sums without IEEE 754 drift (0.1 + 0.2 = 0.3, not 0.30000000000000004)
	const a = parseDecimalToMilliunits("0.1")!;
	const b = parseDecimalToMilliunits("0.2")!;
	expect(milliunitsToNumber(a + b, 3)).toBe(0.3);
	expect(
		milliunitsToNumber(
			parseDecimalToMilliunits("19.99")! + parseDecimalToMilliunits("29.99")!,
			2,
		),
	).toBe(49.98);
	expect(
		milliunitsToNumber(
			parseDecimalToMilliunits("10.005")! + parseDecimalToMilliunits("10.005")!,
			2,
		),
	).toBe(20.01);
	expect(divideAndRoundMilliunits(parseDecimalToMilliunits("10")!, 3n, 2)).toBe(3.33);
	expect(milliunitsToNumber(convertMilliunits(parseDecimalToMilliunits("19.99")!, 1.1), 2)).toBe(
		21.99,
	);

	// Mixed-currency safety: never naively sum USD + EUR without rates
	const mixedNoRates = aggregateRevenueBuckets([
		{ currency: "USD", totalMilliunits: 50_000n, conversions: 1 },
		{ currency: "EUR", totalMilliunits: 40_000n, conversions: 1 },
	]);
	expect(mixedNoRates.revenue).toEqual([
		{ currency: "EUR", total: 40, average: 40, conversions: 1 },
		{ currency: "USD", total: 50, average: 50, conversions: 1 },
	]);
	expect(mixedNoRates.reportingRevenue).toBeUndefined();

	// Fixed exchange rate conversion succeeds when all currencies are covered
	const mixedWithRates = aggregateRevenueBuckets(
		[
			{ currency: "USD", totalMilliunits: 50_000n, conversions: 1 },
			{ currency: "EUR", totalMilliunits: 40_000n, conversions: 1 },
		],
		{ reportingCurrency: "USD", exchangeRates: { EUR: 1.1 } },
	);
	expect(mixedWithRates.reportingRevenue).toEqual({
		currency: "USD",
		total: 94,
		average: 47,
	});

	// Partial rates must STILL refuse to produce reportingRevenue (never drop GBP)
	const partialRates = aggregateRevenueBuckets(
		[
			{ currency: "USD", totalMilliunits: 50_000n, conversions: 1 },
			{ currency: "EUR", totalMilliunits: 40_000n, conversions: 1 },
			{ currency: "GBP", totalMilliunits: 10_000n, conversions: 1 },
		],
		{ reportingCurrency: "USD", exchangeRates: { EUR: 1.1 } },
	);
	expect(partialRates.reportingRevenue).toBeUndefined();
});

test("Stats v2 computes exact single-currency revenue, enforces mixed-currency safety, and converts with fixed rates", async () => {
	const store = await openStore();
	const goals: GoalDefinition[] = [
		{ id: "purchase-usd", name: "Purchase USD", kind: "event", value: "Purchase", currency: "USD" },
		{ id: "purchase-eur", name: "Purchase EUR", kind: "event", value: "Purchase", currency: "EUR" },
		{ id: "purchase-all", name: "Purchase All", kind: "event", value: "Purchase" },
		{ id: "signup", name: "Signup", kind: "event", value: "Signup" },
	];

	await store.ingest({
		id: "rev-single",
		teamId: scope.teamId,
		events: [
			makeEvent("v1", "pageview", 0, { source: "Google", pathname: "/pricing" }),
			makeEvent("v1", "Purchase", 10, {
				source: "Google",
				pathname: "/checkout",
				revenue: { amount: "0.10", currency: "USD" },
			}),
			makeEvent("v2", "pageview", 20, { source: "Google", pathname: "/pricing" }),
			makeEvent("v2", "Purchase", 30, {
				source: "Google",
				pathname: "/checkout",
				revenue: { amount: "0.20", currency: "USD" },
			}),
			makeEvent("v3", "Signup", 40, { source: "Bing", pathname: "/signup" }),
		],
	});

	// Single-currency exact decimal aggregation (0.10 + 0.20 === 0.30, average === 0.15)
	const single = await store.statsQuery(
		scope,
		{
			site_id: "shop.test",
			date_range: ["2026-10-01", "2026-10-01"],
			metrics: ["visitors", "total_revenue", "average_revenue"],
			filters: [["is", "event:goal", ["Purchase USD"]]],
		},
		goals,
	);
	expect(single.results).toEqual([
		{
			dimensions: [],
			metrics: [
				2,
				{ value: 0.3, currency: "USD" },
				{ value: 0.15, currency: "USD" },
			],
		},
	]);
	expect(single.meta.metric_warnings).toBeUndefined();

	// Non-revenue goal returns null + no_revenue_goals_matching (never fabricates 0)
	const noRev = await store.statsQuery(
		scope,
		{
			site_id: "shop.test",
			date_range: ["2026-10-01", "2026-10-01"],
			metrics: ["visitors", "total_revenue", "average_revenue"],
			filters: [["is", "event:goal", ["Signup"]]],
		},
		goals,
	);
	expect(noRev.results).toEqual([{ dimensions: [], metrics: [1, null, null] }]);
	expect((noRev.meta.metric_warnings as Record<string, { code: string }>).total_revenue?.code).toBe(
		"no_revenue_goals_matching",
	);

	// Now ingest an EUR purchase from Newsletter -> mixed currencies!
	await store.ingest({
		id: "rev-eur",
		teamId: scope.teamId,
		events: [
			makeEvent("v4", "pageview", 50, {
				source: "Newsletter",
				utmSource: "newsletter",
				utmMedium: "email",
				utmCampaign: "digest",
				pathname: "/offer",
			}),
			makeEvent("v4", "Purchase", 60, {
				source: "Newsletter",
				utmSource: "newsletter",
				utmMedium: "email",
				utmCampaign: "digest",
				pathname: "/checkout",
				revenue: { amount: "40.00", currency: "EUR" },
			}),
		],
	});

	// Without exchange rates, unscoped aggregate across USD + EUR returns null + mixed_currencies_without_rates
	const mixed = await store.statsQuery(
		scope,
		{
			site_id: "shop.test",
			date_range: ["2026-10-01", "2026-10-01"],
			metrics: ["total_revenue", "average_revenue"],
		},
		goals,
	);
	expect(mixed.results).toEqual([{ dimensions: [], metrics: [null, null] }]);
	expect(
		(mixed.meta.metric_warnings as Record<string, { code: string }>).total_revenue?.code,
	).toBe("mixed_currencies_without_rates");
	expect(
		(mixed.meta.metric_warnings as Record<string, { code: string }>).average_revenue?.code,
	).toBe("mixed_currencies_without_rates");

	// Grouping by event:goal isolates USD-only and EUR-only goals, while unscoped Purchase All flags mixed
	const byGoal = await store.statsQuery(
		scope,
		{
			site_id: "shop.test",
			date_range: ["2026-10-01", "2026-10-01"],
			dimensions: ["event:goal"],
			metrics: ["visitors", "total_revenue", "average_revenue"],
		},
		goals,
	);
	const goalMap = new Map(byGoal.results.map((r) => [String(r.dimensions[0]), r.metrics]));
	expect(goalMap.get("Purchase USD")).toEqual([
		3,
		{ value: 0.3, currency: "USD" },
		{ value: 0.15, currency: "USD" },
	]);
	expect(goalMap.get("Purchase EUR")).toEqual([
		3,
		{ value: 40, currency: "EUR" },
		{ value: 40, currency: "EUR" },
	]);
	expect(goalMap.get("Purchase All")).toEqual([3, null, null]);
	expect(goalMap.get("Signup")).toEqual([1, null, null]);

	// With reportingCurrency + fixed exchangeRates, mixed USD + EUR converts accurately: 0.30 USD + (40 EUR * 1.1 = 44.00 USD) = 44.30 USD
	const converted = await store.statsQuery(
		{ ...scope, reportingCurrency: "USD", exchangeRates: { EUR: 1.1 } } as typeof scope,
		{
			site_id: "shop.test",
			date_range: ["2026-10-01", "2026-10-01"],
			metrics: ["total_revenue", "average_revenue"],
		},
		goals,
	);
	expect(converted.results).toEqual([
		{
			dimensions: [],
			metrics: [
				{ value: 44.3, currency: "USD" },
				{ value: 14.77, currency: "USD" },
			],
		},
	]);
	expect(converted.meta.metric_warnings).toBeUndefined();

	// Breakdown by visit:source with order_by total_revenue desc
	const bySource = await store.statsQuery(
		{ ...scope, reportingCurrency: "USD", exchangeRates: { EUR: 1.1 } } as typeof scope,
		{
			site_id: "shop.test",
			date_range: ["2026-10-01", "2026-10-01"],
			dimensions: ["visit:source"],
			metrics: ["total_revenue", "visitors"],
			order_by: [["total_revenue", "desc"]],
		},
		goals,
	);
	expect(bySource.results[0]).toEqual({
		dimensions: ["Newsletter"],
		metrics: [{ value: 44, currency: "USD" }, 1],
	});
	expect(bySource.results[1]).toEqual({
		dimensions: ["Google"],
		metrics: [{ value: 0.3, currency: "USD" }, 2],
	});
	expect(bySource.results[2]).toEqual({
		dimensions: ["Bing"],
		metrics: [null, 1],
	});
});

test("Stats v2 falls back to CE revenue_reporting_amount / revenue_reporting_currency", async () => {
	const store = await openStore();
	// Seed a normal event first so the team catalog is created, then insert a CE-style row with only reporting columns.
	await store.ingest({
		id: "seed-ce-fallback",
		teamId: scope.teamId,
		events: [makeEvent("v1", "pageview", 0)],
	});
	const dbAlias = [...(store as unknown as { attached: Map<string, string> }).attached.keys()][0]!;
	const conn = (store as unknown as { connection: import("@duckdb/node-api").DuckDBConnection }).connection;
	await conn.run(
		`INSERT INTO ${dbAlias}.events (
			id, site_id, received_at, sequence, visitor_id, session_id, name,
			hostname, pathname, props, interactive, referrer, source,
			utm_source, utm_medium, utm_campaign, utm_content, utm_term,
			browser, os, device, country, scroll_depth, engagement_time,
			revenue_amount, revenue_currency, revenue_reporting_amount, revenue_reporting_currency
		) VALUES (
			'ce-rev-1', ?, ?, 999, 'v1', 's-ce', 'Purchase',
			'shop.test', '/checkout', '{}', true, '', 'Google',
			'', '', '', '', '',
			'Chrome', 'macOS', 'Desktop', 'US', NULL, 0,
			NULL, NULL, 75.500, 'GBP'
		)`,
		[scope.siteId, BigInt(at + 5000)],
	);

	const res = await store.statsQuery(scope, {
		site_id: "shop.test",
		date_range: ["2026-10-01", "2026-10-01"],
		metrics: ["total_revenue", "average_revenue"],
	});
	expect(res.results).toEqual([
		{
			dimensions: [],
			metrics: [
				{ value: 75.5, currency: "GBP" },
				{ value: 75.5, currency: "GBP" },
			],
		},
	]);
});

test("HistoryReports attributes currency-safe revenue across totals, source, channel, entry_page, page, UTM, and goals", async () => {
	const store = await openStore();
	const goals: GoalDefinition[] = [
		{ id: "g-usd", name: "Checkout USD", kind: "event", value: "Purchase", currency: "USD" },
		{ id: "g-all", name: "All Purchases", kind: "event", value: "Purchase" },
		{ id: "g-page", name: "Pricing visit", kind: "page", value: "/pricing" },
	];

	await store.ingest({
		id: "attr-batch",
		teamId: scope.teamId,
		events: [
			// Session 1: Google / Paid Search / fall_launch -> enters /pricing -> purchases $19.99 USD on /checkout
			makeEvent("u1", "pageview", 0, {
				source: "Google",
				utmSource: "google",
				utmMedium: "cpc",
				utmCampaign: "fall_launch",
				pathname: "/pricing",
			}),
			makeEvent("u1", "pageview", 5, {
				source: "Google",
				utmSource: "google",
				utmMedium: "cpc",
				utmCampaign: "fall_launch",
				pathname: "/checkout",
			}),
			makeEvent("u1", "Purchase", 10, {
				source: "Google",
				utmSource: "google",
				utmMedium: "cpc",
				utmCampaign: "fall_launch",
				pathname: "/checkout",
				revenue: { amount: "19.99", currency: "USD" },
			}),
			// Session 2: Newsletter / Email / winter_promo -> enters /blog -> purchases €50.00 EUR on /checkout
			makeEvent("u2", "pageview", 20, {
				source: "Newsletter",
				utmSource: "newsletter",
				utmMedium: "email",
				utmCampaign: "winter_promo",
				pathname: "/blog",
			}),
			makeEvent("u2", "Purchase", 30, {
				source: "Newsletter",
				utmSource: "newsletter",
				utmMedium: "email",
				utmCampaign: "winter_promo",
				pathname: "/checkout",
				revenue: { amount: "50.00", currency: "EUR" },
			}),
			// Session 3: Google / Paid Search -> enters /pricing -> no purchase
			makeEvent("u3", "pageview", 40, {
				source: "Google",
				utmSource: "google",
				utmMedium: "cpc",
				utmCampaign: "fall_launch",
				pathname: "/pricing",
			}),
		],
	});

	const baseReq: ReportRequest = {
		...scope,
		start: Date.UTC(2026, 9, 1),
		end: Date.UTC(2026, 9, 2),
	};

	// Without reportingCurrency: mixed currencies never summed into reportingRevenue
	const totalsRaw = await store.overviewTotals(baseReq);
	expect(totalsRaw.revenue).toEqual([
		{ currency: "EUR", total: 50, average: 50, conversions: 1 },
		{ currency: "USD", total: 19.99, average: 19.99, conversions: 1 },
	]);
	expect(totalsRaw.reportingRevenue).toBeUndefined();

	// With reportingCurrency + exchangeRates: totals convert accurately
	const convertedReq: ReportRequest = {
		...baseReq,
		reportingCurrency: "USD",
		exchangeRates: { EUR: 1.1 },
	};
	const totalsConverted = await store.overviewTotals(convertedReq);
	expect(totalsConverted.reportingRevenue).toEqual({
		currency: "USD",
		total: 74.99,
		average: 37.5,
	});

	// Source breakdown attribution
	const sources = await store.breakdown(convertedReq, "source");
	const google = sources.rows.find((r) => r.name === "Google")!;
	const newsletter = sources.rows.find((r) => r.name === "Newsletter")!;
	expect(google.revenue).toEqual([{ currency: "USD", total: 19.99, average: 19.99, conversions: 1 }]);
	expect(google.reportingRevenue).toEqual({ currency: "USD", total: 19.99, average: 19.99 });
	expect(newsletter.revenue).toEqual([{ currency: "EUR", total: 50, average: 50, conversions: 1 }]);
	expect(newsletter.reportingRevenue).toEqual({ currency: "USD", total: 55, average: 55 });

	// Channel breakdown attribution
	const channels = await store.breakdown(convertedReq, "channel");
	expect(channels.rows.find((r) => r.name === "Paid Search")?.reportingRevenue?.total).toBe(19.99);
	expect(channels.rows.find((r) => r.name === "Email")?.reportingRevenue?.total).toBe(55);

	// Entry page attribution (purchase happened on /checkout, attributed back to entry page /pricing and /blog)
	const entryPages = await store.breakdown(convertedReq, "entry_page");
	expect(entryPages.rows.find((r) => r.name === "/pricing")?.revenue).toEqual([
		{ currency: "USD", total: 19.99, average: 19.99, conversions: 1 },
	]);
	expect(entryPages.rows.find((r) => r.name === "/blog")?.revenue).toEqual([
		{ currency: "EUR", total: 50, average: 50, conversions: 1 },
	]);

	// Page breakdown attribution (both USD + EUR purchases happened on /checkout)
	const pages = await store.breakdown(convertedReq, "page");
	const checkout = pages.rows.find((r) => r.name === "/checkout")!;
	expect(checkout.revenue).toEqual([
		{ currency: "EUR", total: 50, average: 50, conversions: 1 },
		{ currency: "USD", total: 19.99, average: 19.99, conversions: 1 },
	]);
	expect(checkout.reportingRevenue).toEqual({ currency: "USD", total: 74.99, average: 37.5 });
	expect(pages.rows.find((r) => r.name === "/pricing")?.revenue).toBeUndefined();

	// UTM campaign attribution
	const utm = await store.breakdown(convertedReq, "utm_campaign");
	expect(utm.rows.find((r) => r.name === "fall_launch")?.reportingRevenue?.total).toBe(19.99);
	expect(utm.rows.find((r) => r.name === "winter_promo")?.reportingRevenue?.total).toBe(55);

	// Goals revenue without rates: g-usd only includes USD, g-all keeps USD & EUR separated, g-page has no revenue
	const goalRaw = await store.goals(baseReq, goals);
	expect(goalRaw.find((g) => g.id === "g-usd")?.revenue).toEqual([
		{ currency: "USD", total: 19.99, average: 19.99, conversions: 1 },
	]);
	expect(goalRaw.find((g) => g.id === "g-all")?.revenue).toEqual([
		{ currency: "EUR", total: 50, average: 50, conversions: 1 },
		{ currency: "USD", total: 19.99, average: 19.99, conversions: 1 },
	]);
	expect(goalRaw.find((g) => g.id === "g-all")?.reportingRevenue).toBeUndefined();
	expect(goalRaw.find((g) => g.id === "g-page")?.revenue).toBeUndefined();

	// Goals revenue with rates converts g-usd (since reportingCurrency === USD === g.currency) and g-all
	const goalConverted = await store.goals(convertedReq, goals);
	expect(goalConverted.find((g) => g.id === "g-usd")?.reportingRevenue).toEqual({
		currency: "USD",
		total: 74.99,
		average: 37.5,
	});
});

test("Funnel computes per-step currency-safe revenue, RPV, deduplicates candidate states, and respects step currency", () => {
	const definition = validFunnel({
		mode: "sequential",
		counting: "sessions",
		windowMinutes: 0,
		steps: [
			{ name: "Pricing", kind: "page", value: "/pricing", match: "exact" },
			{ name: "Purchase", kind: "event", value: "Purchase", match: "exact" },
		],
	});
	const base = {
		page: "/pricing",
		props: {},
		eligible: true,
		lastAt: 5000,
	};
	const events: JourneyEvent[] = [
		// Session 1 enters twice (candidate deduplication test) then buys $100 USD
		{ ...base, id: "s1-1", session: "s1", visitor: "v1", time: 1000, sequence: "1", name: "pageview" },
		{ ...base, id: "s1-2", session: "s1", visitor: "v1", time: 1500, sequence: "2", name: "pageview" },
		{
			...base,
			id: "s1-3",
			session: "s1",
			visitor: "v1",
			time: 2000,
			sequence: "3",
			name: "Purchase",
			revenueAmount: "100.00",
			revenueCurrency: "USD",
		},
		// Session 2 enters and buys €50 EUR
		{ ...base, id: "s2-1", session: "s2", visitor: "v2", time: 1000, sequence: "4", name: "pageview" },
		{
			...base,
			id: "s2-2",
			session: "s2",
			visitor: "v2",
			time: 2000,
			sequence: "5",
			name: "Purchase",
			revenueAmount: "50.00",
			revenueCurrency: "EUR",
		},
		// Session 3 & 4 enter and drop off (4 total entrants)
		{ ...base, id: "s3-1", session: "s3", visitor: "v3", time: 1000, sequence: "6", name: "pageview" },
		{ ...base, id: "s4-1", session: "s4", visitor: "v4", time: 1000, sequence: "7", name: "pageview" },
	];

	const baseQ: ReportRequest = {
		teamId: "t",
		siteId: "s",
		timezone: "UTC",
		start: 0,
		end: 10000,
	};

	// Without exchange rates: mixed currencies stay separate; RPV divided by 4 entrants -> $25 USD, €12.50 EUR
	const raw = funnelResult(events, definition, baseQ, 20000);
	expect(raw.steps[0]?.revenue).toBeUndefined();
	expect(raw.steps[1]).toMatchObject({
		count: 2,
		rate: 50,
		revenue: [
			{ currency: "EUR", total: 50, average: 50, conversions: 1 },
			{ currency: "USD", total: 100, average: 100, conversions: 1 },
		],
		revenuePerVisitor: [
			{ currency: "EUR", value: 12.5 },
			{ currency: "USD", value: 25 },
		],
	});
	expect(raw.steps[1]?.reportingRevenue).toBeUndefined();
	expect(raw.steps[1]?.reportingRevenuePerVisitor).toBeUndefined();

	// With reportingCurrency + exchangeRates: $100 + (€50 * 1.1 = $55) = $155 total, RPV = $155 / 4 = $38.75
	const converted = funnelResult(
		events,
		definition,
		{ ...baseQ, reportingCurrency: "USD", exchangeRates: { EUR: 1.1 } },
		20000,
	);
	expect(converted.steps[1]?.reportingRevenue).toEqual({
		currency: "USD",
		total: 155,
		average: 77.5,
	});
	expect(converted.steps[1]?.reportingRevenuePerVisitor).toEqual({
		currency: "USD",
		value: 38.75,
	});

	// Currency-scoped step (from goalToFunnelStep) without exchange rates only attributes USD
	const usdOnlyFunnel = validFunnel({
		...definition,
		steps: [
			definition.steps[0]!,
			goalToFunnelStep({
				id: "g-usd",
				name: "Purchase USD",
				kind: "event",
				value: "Purchase",
				currency: "USD",
			}),
		],
	});
	const scoped = funnelResult(events, usdOnlyFunnel, baseQ, 20000);
	expect(scoped.steps[1]?.revenue).toEqual([
		{ currency: "USD", total: 100, average: 100, conversions: 1 },
	]);
	expect(scoped.steps[1]?.revenuePerVisitor).toEqual([
		{ currency: "USD", value: 25 },
	]);
});

test("Stats v2 filteredGoalCurrency ignores not/has_done/has_not_done/or, handles duplicate goal names, cross-currency sort, pagination warnings, imports gap, and exact DECIMAL average", async () => {
	const store = await openStore();
	const goals: GoalDefinition[] = [
		{ id: "g-usd", name: "Purchase USD", kind: "event", value: "Purchase", currency: "USD" },
		{ id: "g-eur", name: "Purchase EUR", kind: "event", value: "Purchase", currency: "EUR" },
		{ id: "g-dup-usd", name: "Checkout", kind: "event", value: "Checkout", currency: "USD" },
		{ id: "g-dup-eur", name: "Checkout", kind: "event", value: "Checkout", currency: "EUR" },
	];

	await store.ingest({
		id: "rev-edge-cases",
		teamId: scope.teamId,
		events: [
			// Exact DECIMAL average test: 1.000 + 1.010 = 2.010 -> average 1.005 MUST round half-away-from-zero to 1.01 (not 1.00!)
			makeEvent("v-dec1", "DecimalTest", 0, {
				source: "DecimalSrc",
				revenue: { amount: "1.000", currency: "USD" },
			}),
			makeEvent("v-dec2", "DecimalTest", 1, {
				source: "DecimalSrc",
				revenue: { amount: "1.010", currency: "USD" },
			}),
			// Session with BOTH Purchase USD and OtherSale EUR (for not/has_done/or filter tests)
			makeEvent("v-mix", "Purchase", 10, {
				source: "MixSrc",
				revenue: { amount: "10.00", currency: "USD" },
			}),
			makeEvent("v-mix", "OtherSale", 11, {
				source: "MixSrc",
				revenue: { amount: "20.00", currency: "EUR" },
			}),
			// Cross-currency ordering test: JPY 10000 vs EUR 200 vs null
			makeEvent("v-jpy", "Sale", 20, {
				source: "JapanSrc",
				revenue: { amount: "10000.00", currency: "JPY" },
			}),
			makeEvent("v-eur", "Sale", 30, {
				source: "EuroSrc",
				revenue: { amount: "200.00", currency: "EUR" },
			}),
			makeEvent("v-zero", "pageview", 40, { source: "NoRevSrc" }),
			// Duplicate goal display name "Checkout" with EUR only
			makeEvent("v-dup", "Checkout", 50, {
				source: "DupSrc",
				revenue: { amount: "50.00", currency: "EUR" },
			}),
		],
	});

	// 1. Exact DECIMAL average (2.01 / 2 = 1.005 -> 1.01, zero IEEE-754 drift)
	const exactAvg = await store.statsQuery(
		scope,
		{
			site_id: "shop.test",
			date_range: ["2026-10-01", "2026-10-01"],
			metrics: ["total_revenue", "average_revenue"],
			filters: [["is", "event:name", ["DecimalTest"]]],
		},
		goals,
	);
	expect(exactAvg.results).toEqual([
		{
			dimensions: [],
			metrics: [
				{ value: 2.01, currency: "USD" },
				{ value: 1.01, currency: "USD" },
			],
		},
	]);

	// 2. filteredGoalCurrency MUST NOT traverse into `not`, `has_done`, `has_not_done`, or `or`
	const notGoal = await store.statsQuery(
		scope,
		{
			site_id: "shop.test",
			date_range: ["2026-10-01", "2026-10-01"],
			metrics: ["total_revenue"],
			filters: [
				["is", "visit:source", ["MixSrc"]],
				["not", ["is", "event:goal", ["Purchase USD"]]],
			],
		},
		goals,
	);
	expect(notGoal.results).toEqual([{ dimensions: [], metrics: [{ value: 20, currency: "EUR" }] }]);

	const hasDoneGoal = await store.statsQuery(
		scope,
		{
			site_id: "shop.test",
			date_range: ["2026-10-01", "2026-10-01"],
			metrics: ["total_revenue"],
			filters: [
				["is", "visit:source", ["MixSrc"]],
				["has_done", ["is", "event:goal", ["Purchase USD"]]],
			],
		},
		goals,
	);
	// MixSrc session has both 10 USD and 20 EUR -> must detect mixed currencies (not silently lock to USD!)
	expect(hasDoneGoal.results).toEqual([{ dimensions: [], metrics: [null] }]);
	expect((hasDoneGoal.meta.metric_warnings as Record<string, { code: string }>).total_revenue?.code).toBe(
		"mixed_currencies_without_rates",
	);

	const orGoal = await store.statsQuery(
		scope,
		{
			site_id: "shop.test",
			date_range: ["2026-10-01", "2026-10-01"],
			metrics: ["total_revenue"],
			filters: [
				["or", [
					["is", "event:goal", ["Purchase USD"]],
					["is", "event:name", ["OtherSale"]],
				]],
			],
		},
		goals,
	);
	expect(orGoal.results).toEqual([{ dimensions: [], metrics: [null] }]);
	expect((orGoal.meta.metric_warnings as Record<string, { code: string }>).total_revenue?.code).toBe(
		"mixed_currencies_without_rates",
	);

	// 3. Duplicate goal display name "Checkout" (USD + EUR) deterministically preserves EUR match
	const dupGoal = await store.statsQuery(
		scope,
		{
			site_id: "shop.test",
			date_range: ["2026-10-01", "2026-10-01"],
			dimensions: ["event:goal"],
			metrics: ["total_revenue"],
			filters: [["is", "event:goal", ["Checkout"]]],
		},
		goals,
	);
	expect(dupGoal.results).toEqual([
		{ dimensions: ["Checkout"], metrics: [{ value: 50, currency: "EUR" }] },
	]);

	// 4. Cross-currency ORDER BY without reportingCurrency sorts by (currency ASC, value DESC) + warns
	const crossCurSort = await store.statsQuery(
		scope,
		{
			site_id: "shop.test",
			date_range: ["2026-10-01", "2026-10-01"],
			dimensions: ["visit:source"],
			metrics: ["total_revenue"],
			filters: [["is", "visit:source", ["JapanSrc", "EuroSrc", "NoRevSrc"]]],
			order_by: [["total_revenue", "desc"]],
		},
		goals,
	);
	expect(crossCurSort.results).toEqual([
		{ dimensions: ["EuroSrc"], metrics: [{ value: 200, currency: "EUR" }] },
		{ dimensions: ["JapanSrc"], metrics: [{ value: 10000, currency: "JPY" }] },
		{ dimensions: ["NoRevSrc"], metrics: [null] },
	]);
	expect(
		(crossCurSort.meta.metric_warnings as Record<string, { code: string }>).total_revenue?.code,
	).toBe("mixed_currencies_across_groups");

	// 5. Pagination & empty-result warning accuracy:
	// (a) Page 2 past end when page 1 has revenue must NOT emit no_revenue_goals_matching
	const pastEnd = await store.statsQuery(
		scope,
		{
			site_id: "shop.test",
			date_range: ["2026-10-01", "2026-10-01"],
			dimensions: ["visit:source"],
			metrics: ["total_revenue"],
			filters: [["is", "visit:source", ["DecimalSrc"]]],
			pagination: { limit: 1, offset: 5 },
		},
		goals,
	);
	expect(pastEnd.results).toEqual([]);
	expect(pastEnd.meta.metric_warnings).toBeUndefined();

	// (b) Configured revenue goal with 0 purchases on an empty day must NOT emit no_revenue_goals_matching
	const emptyDayConfigured = await store.statsQuery(
		scope,
		{
			site_id: "shop.test",
			date_range: ["2026-10-02", "2026-10-02"],
			metrics: ["visitors", "total_revenue"],
			filters: [["is", "event:goal", ["Purchase USD"]]],
		},
		goals,
	);
	expect(emptyDayConfigured.results).toEqual([{ dimensions: [], metrics: [0, null] }]);
	expect(emptyDayConfigured.meta.metric_warnings).toBeUndefined();

	// (c) Page 1 showing a non-mixed row still reports mixed_currencies_without_rates if another row is mixed
	const pagedMixed = await store.statsQuery(
		scope,
		{
			site_id: "shop.test",
			date_range: ["2026-10-01", "2026-10-01"],
			dimensions: ["visit:source"],
			metrics: ["total_revenue"],
			filters: [["is", "visit:source", ["DecimalSrc", "MixSrc"]]],
			order_by: [["visit:source", "asc"]],
			pagination: { limit: 1, offset: 0 },
		},
		goals,
	);
	expect(pagedMixed.results).toEqual([
		{ dimensions: ["DecimalSrc"], metrics: [{ value: 2.01, currency: "USD" }] },
	]);
	expect(
		(pagedMixed.meta.metric_warnings as Record<string, { code: string }>).total_revenue?.code,
	).toBe("mixed_currencies_without_rates");

	// 6. Native + imported union sets revenue to NULL for groups covered by imported aggregates
	const dir = dirs.at(-1)!;
	const files = {
		visitors: "date,visitors,visits,pageviews,bounces,visit_duration\n2025-01-01,10,10,10,0,100\n",
		sources: "date,source,visitors,visits,pageviews,bounces,visit_duration\n2025-01-01,DecimalSrc,10,10,10,0,100\n",
	};
	const paths = Object.entries(files).map(([table, data]) => {
		const filename = `imported_${table}_20250101_20250101.csv`;
		const path = join(dir, filename);
		writeFileSync(path, data);
		return { filename, path };
	});
	await store.stageImport(
		{ id: "rev-imp-1", teamId: scope.teamId, siteId: scope.siteId, source: "plausible-csv", timezone: "UTC" },
		paths,
	);
	await store.publishImport(scope.teamId, scope.siteId, "rev-imp-1");

	const merged = await store.statsQuery(
		scope,
		{
			site_id: "shop.test",
			date_range: ["2025-01-01", "2026-10-01"],
			dimensions: ["visit:source"],
			metrics: ["visitors", "total_revenue", "average_revenue"],
			filters: [["is", "visit:source", ["DecimalSrc", "EuroSrc"]]],
			include: { imports: true },
		},
		goals,
	);
	const mergedMap = new Map(merged.results.map((r) => [String(r.dimensions[0]), r.metrics]));
	// DecimalSrc has imported aggregate coverage -> revenue MUST be null (never native-only alongside 12 combined visitors)
	expect(mergedMap.get("DecimalSrc")).toEqual([12, null, null]);
	// EuroSrc is native-only -> retains exact native revenue
	expect(mergedMap.get("EuroSrc")).toEqual([
		1,
		{ value: 200, currency: "EUR" },
		{ value: 200, currency: "EUR" },
	]);
	expect(merged.meta.revenue_imports_warning).toBeTruthy();

	const totalMerged = await store.statsQuery(
		scope,
		{
			site_id: "shop.test",
			date_range: ["2025-01-01", "2026-10-01"],
			metrics: ["visitors", "total_revenue"],
			include: { imports: true },
		},
		goals,
	);
	expect(totalMerged.results[0]?.metrics[1]).toBeNull();
	expect(
		(totalMerged.meta.metric_warnings as Record<string, { code: string }>).total_revenue?.code,
	).toBe("imports_lack_revenue");
});

test("CE dual-column revenue_reporting_* resolution is 100% consistent across Stats v2, HistoryReports, and Funnels", async () => {
	const store = await openStore();
	const goals: GoalDefinition[] = [
		{ id: "g-any", name: "Purchase Any", kind: "event", value: "Purchase" },
		{ id: "g-usd", name: "Purchase USD", kind: "event", value: "Purchase", currency: "USD" },
	];

	// Seed a session first, then insert CE-style events carrying BOTH source and reporting currency columns.
	await store.ingest({
		id: "ce-dual-seed",
		teamId: scope.teamId,
		events: [makeEvent("v-ce", "pageview", 0, { source: "Google", pathname: "/checkout" })],
	});
	const dbAlias = [...(store as unknown as { attached: Map<string, string> }).attached.keys()][0]!;
	const conn = (store as unknown as { connection: import("@duckdb/node-api").DuckDBConnection }).connection;
	const sessId = String(
		((await conn.runAndReadAll(`SELECT id FROM ${dbAlias}.sessions LIMIT 1`)).getRowObjectsJson()[0] as { id: string }).id,
	);
	await conn.run(
		`INSERT INTO ${dbAlias}.events (
			id, site_id, received_at, sequence, visitor_id, session_id, name,
			hostname, pathname, props, interactive, referrer, source,
			utm_source, utm_medium, utm_campaign, utm_content, utm_term,
			browser, os, device, country, scroll_depth, engagement_time,
			revenue_amount, revenue_currency, revenue_reporting_amount, revenue_reporting_currency
		) VALUES (
			'ce-dual-1', ?, ?, 2, 'v-ce', ?, 'Purchase',
			'shop.test', '/checkout', '{}', true, '', 'Google',
			'', '', '', '', '',
			'Chrome', 'macOS', 'Desktop', 'US', NULL, 0,
			10000.000, 'JPY', 65.000, 'USD'
		)`,
		[scope.siteId, BigInt(at + 5000), sessId],
	);
	await conn.run(
		`UPDATE ${dbAlias}.sessions SET last_at=?, last_behavior_at=? WHERE id=?`,
		[BigInt(at + 5000), BigInt(at + 5000), sessId],
	);

	// Case A: reportingCurrency = 'USD', no JPY rate -> all three engines pick revenue_reporting_* = 65.00 USD
	const reqUsd: ReportRequest = {
		...scope,
		start: Date.UTC(2026, 9, 1),
		end: Date.UTC(2026, 9, 2),
		reportingCurrency: "USD",
		exchangeRates: { EUR: 1.1 },
	};
	const statsUsd = await store.statsQuery(
		{ ...scope, reportingCurrency: "USD", exchangeRates: { EUR: 1.1 } },
		{ site_id: "shop.test", date_range: ["2026-10-01", "2026-10-01"], metrics: ["total_revenue"] },
		goals,
	);
	const totalsUsd = await store.overviewTotals(reqUsd);
	const sourceUsd = await store.breakdown(reqUsd, "source");
	const pageUsd = await store.breakdown(reqUsd, "page");
	const goalsUsd = await store.goals(reqUsd, goals);
	const funnelUsd = await store.funnel(reqUsd, {
		mode: "sequential",
		counting: "sessions",
		windowMinutes: 0,
		steps: [
			{ name: "Page", kind: "page", value: "/checkout", match: "exact" },
			{ name: "Purchase", kind: "event", value: "Purchase", match: "exact" },
		],
	});

	expect(statsUsd.results[0]?.metrics[0]).toEqual({ value: 65, currency: "USD" });
	expect(totalsUsd.reportingRevenue).toEqual({ currency: "USD", total: 65, average: 65 });
	expect(sourceUsd.rows[0]?.reportingRevenue).toEqual({ currency: "USD", total: 65, average: 65 });
	expect(pageUsd.rows[0]?.reportingRevenue).toEqual({ currency: "USD", total: 65, average: 65 });
	expect(goalsUsd.find((g) => g.id === "g-any")?.reportingRevenue).toEqual({ currency: "USD", total: 65, average: 65 });
	expect(goalsUsd.find((g) => g.id === "g-usd")?.reportingRevenue).toEqual({ currency: "USD", total: 65, average: 65 });
	expect(funnelUsd.steps[1]?.reportingRevenue).toEqual({ currency: "USD", total: 65, average: 65 });

	// Case B: reportingCurrency = 'EUR', exchangeRates = { USD: 0.92 } (no JPY rate) -> all three engines convert 65 USD * 0.92 = 59.80 EUR
	const reqEur: ReportRequest = {
		...scope,
		start: Date.UTC(2026, 9, 1),
		end: Date.UTC(2026, 9, 2),
		reportingCurrency: "EUR",
		exchangeRates: { USD: 0.92 },
	};
	const statsEur = await store.statsQuery(
		{ ...scope, reportingCurrency: "EUR", exchangeRates: { USD: 0.92 } },
		{ site_id: "shop.test", date_range: ["2026-10-01", "2026-10-01"], metrics: ["total_revenue"] },
		goals,
	);
	const totalsEur = await store.overviewTotals(reqEur);
	const goalsEur = await store.goals(reqEur, goals);
	const funnelEur = await store.funnel(reqEur, {
		mode: "sequential",
		counting: "sessions",
		windowMinutes: 0,
		steps: [
			{ name: "Page", kind: "page", value: "/checkout", match: "exact" },
			{ name: "Purchase", kind: "event", value: "Purchase", match: "exact" },
		],
	});

	expect(statsEur.results[0]?.metrics[0]).toEqual({ value: 59.8, currency: "EUR" });
	expect(totalsEur.reportingRevenue).toEqual({ currency: "EUR", total: 59.8, average: 59.8 });
	expect(goalsEur.find((g) => g.id === "g-any")?.reportingRevenue).toEqual({ currency: "EUR", total: 59.8, average: 59.8 });
	expect(funnelEur.steps[1]?.reportingRevenue).toEqual({ currency: "EUR", total: 59.8, average: 59.8 });
});
