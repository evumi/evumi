import { expect, test } from "bun:test";
import { Elysia } from "elysia";
import {
	ControlDatabase,
	createApiKey,
	saveGoal,
	savePreferences,
	siteGoals,
	sitePreferences,
} from "@evumi/db";
import { HttpError, defaultPublicSettings, validExchangeRates } from "@evumi/shared";
import { sitesApiModule } from "./module/sites-api";
import { metricDelta } from "./services/analytics-query";
import { publicReportData } from "./services/public-reports";
import { ReportService } from "./services/reports";

function setup() {
	const db = new ControlDatabase(":memory:");
	db.sqlite
		.query(
			"INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,0,NULL,0,0)",
		)
		.run("owner", "Owner", "owner@example.invalid");
	const team = db.createTeam("owner", "Commerce");
	const site = db.createSite("owner", team.id, "shop.test", "UTC");
	const key = createApiKey(db, "owner", team.id, { name: "mgmt", kind: "sites" });
	const app = new Elysia()
		.onError(({ error, set }) => {
			const resolved = error instanceof HttpError ? error : error instanceof Error && error.cause instanceof HttpError ? error.cause : error;
			set.status = resolved instanceof HttpError ? resolved.status : 500;
			return { error: resolved instanceof Error ? resolved.message : "Request failed" };
		})
		.use(
			new Elysia({ prefix: "/api" }).use(
				sitesApiModule(db, "revenue-sites-api-test-secret", async () => []),
			),
		);
	const request = async (path: string, method = "GET", body?: unknown) => {
		const res = await app.handle(
			new Request("http://localhost/api/v1/sites" + path, {
				method,
				headers: {
					authorization: "Bearer " + key.token,
					...(body !== undefined ? { "content-type": "application/json" } : {}),
				},
				body: body !== undefined ? JSON.stringify(body) : undefined,
			}),
		);
		return { status: res.status, data: await res.json() };
	};
	return { db, team, site, request };
}

test("Goal currency CRUD, sitePreferences reporting currency & exchange rates, and ReportService forwarding", async () => {
	const { db, site } = setup();
	try {
		// Create, read, update, and clear currency on goals stored inside goals.rule JSON
		const created = saveGoal(db, "owner", site.id, {
			name: "Checkout USD",
			kind: "event",
			value: "Purchase",
			currency: "usd",
		});
		expect(created.currency).toBe("USD");
		expect(siteGoals(db, site.id)).toEqual([created]);

		// Same event with different currency can coexist
		const createdEur = saveGoal(db, "owner", site.id, {
			name: "Checkout EUR",
			kind: "event",
			value: "Purchase",
			currency: "EUR",
		});
		expect(createdEur.currency).toBe("EUR");
		expect(siteGoals(db, site.id)).toHaveLength(2);

		// Duplicate event + currency is rejected
		expect(() =>
			saveGoal(db, "owner", site.id, {
				name: "Duplicate USD",
				kind: "event",
				value: "Purchase",
				currency: "USD",
			}),
		).toThrow();

		// Update currency and clear it
		const updated = saveGoal(
			db,
			"owner",
			site.id,
			{ name: "Checkout GBP", kind: "event", value: "Purchase", currency: "GBP" },
			created.id,
		);
		expect(updated.currency).toBe("GBP");
		const cleared = saveGoal(
			db,
			"owner",
			site.id,
			{ name: "Checkout Any", kind: "event", value: "Purchase", currency: "" },
			created.id,
		);
		expect(cleared.currency).toBeUndefined();

		// Site preferences reportingCurrency & exchangeRates validation & persistence
		expect(() =>
			savePreferences(db, "owner", site.id, { exchangeRates: { EUR: 1.1 } }),
		).toThrow("reporting currency");

		const savedPrefs = savePreferences(db, "owner", site.id, {
			reportingCurrency: "usd",
			exchangeRates: { eur: 1.1, cny: 0.14 },
		});
		expect(savedPrefs.reportingCurrency).toBe("USD");
		expect(savedPrefs.exchangeRates).toEqual({ CNY: 0.14, EUR: 1.1 });
		expect(sitePreferences(db, site.id).reportingCurrency).toBe("USD");
		expect(sitePreferences(db, site.id).exchangeRates).toEqual({ CNY: 0.14, EUR: 1.1 });

		// ReportService injects server-side reportingCurrency & exchangeRates and ignores forged client values
		let forwarded: Record<string, unknown> | undefined;
		const reports = new ReportService(db, async (_path, payload) => {
			forwarded = payload as Record<string, unknown>;
			return { rows: [], hasMore: false, totalVisitors: 0, dimension: "source" };
		});
		await reports.breakdown(
			{ kind: "user", userId: "owner" },
			site.id,
			{
				start: Date.UTC(2026, 9, 1),
				end: Date.UTC(2026, 9, 2),
				reportingCurrency: "JPY",
				exchangeRates: { USD: 999 },
			},
			"source",
		);
		expect(forwarded?.reportingCurrency).toBe("USD");
		expect(forwarded?.exchangeRates).toEqual({ CNY: 0.14, EUR: 1.1 });

		// Clearing reportingCurrency clears exchangeRates cleanly
		const clearedPrefs = savePreferences(db, "owner", site.id, {
			reportingCurrency: null,
		});
		expect(clearedPrefs.reportingCurrency).toBeUndefined();
		expect(clearedPrefs.exchangeRates).toBeUndefined();
	} finally {
		db.close();
	}
});

test("Sites API PUT and GET /v1/sites/goals support currency and scroll_threshold with idempotency", async () => {
	const { db, request } = setup();
	try {
		const revGoal = await request("/goals", "PUT", {
			site_id: "shop.test",
			goal_type: "event",
			event_name: "Purchase",
			display_name: "Checkout USD",
			currency: "usd",
		});
		expect(revGoal.status).toBe(200);
		expect(revGoal.data).toMatchObject({
			domain: "shop.test",
			goal_type: "event",
			event_name: "Purchase",
			display_name: "Checkout USD",
			currency: "USD",
		});

		// Idempotent repeat returns same ID
		const repeat = await request("/goals", "PUT", {
			site_id: "shop.test",
			goal_type: "event",
			event_name: "Purchase",
			display_name: "Ignored",
			currency: "USD",
		});
		expect(repeat.status).toBe(200);
		expect(repeat.data.id).toBe(revGoal.data.id);

		// Scroll threshold support on page goal
		const scrollGoal = await request("/goals", "PUT", {
			site_id: "shop.test",
			goal_type: "page",
			page_path: "/pricing*",
			display_name: "Pricing deep read",
			scroll_threshold: 75,
		});
		expect(scrollGoal.status).toBe(200);
		expect(scrollGoal.data).toMatchObject({
			domain: "shop.test",
			goal_type: "page",
			page_path: "/pricing*",
			scroll_threshold: 75,
		});

		// GET returns both currency and scroll_threshold
		const list = await request("/goals?site_id=shop.test");
		expect(list.status).toBe(200);
		expect(list.data.goals).toHaveLength(2);
		expect(list.data.goals.find((g: { id: string }) => g.id === revGoal.data.id)?.currency).toBe(
			"USD",
		);
		expect(
			list.data.goals.find((g: { id: string }) => g.id === scrollGoal.data.id)?.scroll_threshold,
		).toBe(75);

		// Reject invalid currency and currency on page goal
		expect(
			(
				await request("/goals", "PUT", {
					site_id: "shop.test",
					goal_type: "event",
					event_name: "Purchase",
					currency: "ZZZ",
				})
			).status,
		).toBe(400);
		expect(
			(
				await request("/goals", "PUT", {
					site_id: "shop.test",
					goal_type: "page",
					page_path: "/thanks",
					currency: "USD",
				})
			).status,
		).toBe(400);
		expect(
			(
				await request("/goals", "PUT", {
					site_id: "shop.test",
					goal_type: "event",
					event_name: "Purchase",
					scroll_threshold: 50,
				})
			).status,
		).toBe(400);
	} finally {
		db.close();
	}
});

test("metricDelta compares matching currency revenue objects and rejects mismatched currencies", () => {
	expect(
		metricDelta(
			"total_revenue",
			{ value: 150, currency: "USD" },
			{ value: 100, currency: "USD" },
		),
	).toEqual({
		absolute: 50,
		change: 50,
		unit: "percent",
		currency: "USD",
	});
	expect(
		metricDelta(
			"total_revenue",
			{ value: 150, currency: "USD" },
			{ value: 100, currency: "EUR" },
		),
	).toEqual({
		absolute: null,
		change: null,
		unit: "percent",
		reason: "currency_mismatch",
	});
});

test("validExchangeRates rejects sub-DECIMAL(18,8) rates below 1e-8 and above 1e9", () => {
	expect(validExchangeRates({ EUR: 1e-8 }, "USD")).toEqual({ EUR: 1e-8 });
	expect(() => validExchangeRates({ EUR: 1e-9 }, "USD")).toThrow("Invalid exchange rate");
	expect(() => validExchangeRates({ EUR: 0 }, "USD")).toThrow("Invalid exchange rate");
	expect(() => validExchangeRates({ EUR: 1e10 }, "USD")).toThrow("Invalid exchange rate");
});

test("publicReportData strips revenue and reportingRevenue recursively whenever goals section is not public", () => {
	const { db, site } = setup();
	try {
		const defaults = defaultPublicSettings();
		db.setSiteVisibility("owner", site.id, true, {
			...defaults,
			sections: { ...defaults.sections, goals: false },
		});
		const hiddenGoalsSite = db.reportSite(null, site.id);
		const overviewPayload = {
			visitors: 10,
			pageviews: 20,
			revenue: [{ currency: "USD", total: 99.5, average: 49.75, conversions: 2 }],
			reportingRevenue: { currency: "USD", total: 99.5, average: 49.75 },
			series: [],
		};
		const breakdownPayload = {
			dimension: "source",
			totalVisitors: 10,
			hasMore: false,
			rows: [
				{
					name: "Google",
					visitors: 10,
					revenue: [{ currency: "USD", total: 99.5, average: 49.75, conversions: 2 }],
					reportingRevenue: { currency: "USD", total: 99.5, average: 49.75 },
				},
			],
		};
		const projectedOverview = publicReportData(db, hiddenGoalsSite, overviewPayload, {
			report: "overview",
		});
		expect(projectedOverview.revenue).toBeUndefined();
		expect(projectedOverview.reportingRevenue).toBeUndefined();
		const projectedBreakdown = publicReportData(db, hiddenGoalsSite, breakdownPayload, {
			report: "breakdown",
			dimension: "source",
		});
		expect(projectedBreakdown.rows[0]?.revenue).toBeUndefined();
		expect(projectedBreakdown.rows[0]?.reportingRevenue).toBeUndefined();

		// When goals section IS public, revenue and reportingRevenue are preserved.
		db.setSiteVisibility("owner", site.id, true, {
			...defaults,
			sections: { ...defaults.sections, goals: true },
		});
		const publicGoalsSite = db.reportSite(null, site.id);
		expect(
			publicReportData(db, publicGoalsSite, overviewPayload, { report: "overview" })
				.reportingRevenue,
		).toEqual(overviewPayload.reportingRevenue);
		expect(
			publicReportData(db, publicGoalsSite, breakdownPayload, {
				report: "breakdown",
				dimension: "source",
			}).rows[0]?.revenue,
		).toEqual(breakdownPayload.rows[0]!.revenue);
	} finally {
		db.close();
	}
});
