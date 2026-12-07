import { afterEach, describe, expect, test } from "bun:test";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import type { GoalDefinition } from "@evumi/shared";
import { buildRetentionSQL, queryRetention } from "./retention";

const DAY = 86_400_000;
const HOUR = 3_600_000;

type EventRow = {
	id?: string;
	siteId?: string;
	receivedAt: number;
	sequence?: number;
	visitorId: string;
	sessionId?: string;
	name?: string;
	hostname?: string;
	pathname?: string;
	props?: Record<string, string>;
	source?: string;
	country?: string;
	scrollDepth?: number | null;
	sourceId?: string;
};

type SessionRow = {
	id: string;
	siteId?: string;
	visitorId: string;
	startedAt: number;
	lastAt: number;
	entryPage: string;
	exitPage: string;
	source?: string;
};

const instances: Array<{ instance: DuckDBInstance; connection: DuckDBConnection }> = [];

afterEach(() => {
	for (const item of instances.splice(0)) {
		try {
			item.connection.closeSync();
		} catch {}
		try {
			item.instance.closeSync();
		} catch {}
	}
});

async function createTestDb() {
	const instance = await DuckDBInstance.create(":memory:", { threads: "1" });
	const connection = await instance.connect();
	instances.push({ instance, connection });

	await connection.run(`
		CREATE TABLE events (
			id VARCHAR NOT NULL,
			site_id VARCHAR NOT NULL,
			received_at BIGINT NOT NULL,
			sequence BIGINT NOT NULL,
			visitor_id VARCHAR NOT NULL,
			session_id VARCHAR NOT NULL,
			name VARCHAR NOT NULL,
			hostname VARCHAR NOT NULL,
			pathname VARCHAR NOT NULL,
			props JSON NOT NULL,
			interactive BOOLEAN NOT NULL,
			referrer VARCHAR NOT NULL,
			source VARCHAR NOT NULL,
			utm_source VARCHAR NOT NULL,
			utm_medium VARCHAR NOT NULL,
			utm_campaign VARCHAR NOT NULL,
			utm_content VARCHAR NOT NULL,
			utm_term VARCHAR NOT NULL,
			browser VARCHAR NOT NULL,
			os VARCHAR NOT NULL,
			device VARCHAR NOT NULL,
			country VARCHAR NOT NULL,
			region VARCHAR DEFAULT '',
			city VARCHAR DEFAULT '',
			region_code VARCHAR DEFAULT '',
			acquisition_channel VARCHAR,
			scroll_depth INTEGER,
			engagement_time BIGINT NOT NULL,
			revenue_amount DECIMAL(18,3),
			revenue_currency VARCHAR,
			order_quality VARCHAR NOT NULL DEFAULT 'received',
			source_id VARCHAR NOT NULL DEFAULT 'native',
			import_id VARCHAR
		);
		CREATE TABLE sessions (
			id VARCHAR NOT NULL,
			site_id VARCHAR NOT NULL,
			visitor_id VARCHAR NOT NULL,
			latest_visitor_id VARCHAR NOT NULL,
			started_at BIGINT NOT NULL,
			last_at BIGINT NOT NULL,
			last_behavior_at BIGINT NOT NULL,
			pageviews BIGINT NOT NULL,
			events BIGINT NOT NULL,
			is_bounce BOOLEAN NOT NULL,
			entry_page VARCHAR NOT NULL,
			exit_page VARCHAR NOT NULL,
			source VARCHAR NOT NULL
		);
	`);

	let seq = 1;
	async function insertEvents(rows: EventRow[]) {
		for (const r of rows) {
			const s = r.sequence ?? seq++;
			await connection.run(
				`INSERT INTO events (
					id, site_id, received_at, sequence, visitor_id, session_id, name,
					hostname, pathname, props, interactive, referrer, source,
					utm_source, utm_medium, utm_campaign, utm_content, utm_term,
					browser, os, device, country, scroll_depth, engagement_time, source_id
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, true, '', ?, '', '', '', '', '', 'Chrome', 'Mac', 'Desktop', ?, ?, 0, ?)`,
				[
					r.id ?? `evt-${s}`,
					r.siteId ?? "site-1",
					BigInt(r.receivedAt),
					BigInt(s),
					r.visitorId,
					r.sessionId ?? `sess-${r.visitorId}-${s}`,
					r.name ?? "pageview",
					r.hostname ?? "example.com",
					r.pathname ?? "/",
					JSON.stringify(r.props ?? {}),
					r.source ?? "",
					r.country ?? "US",
					r.scrollDepth ?? null,
					r.sourceId ?? "native",
				],
			);
		}
	}

	async function insertSessions(rows: SessionRow[]) {
		for (const s of rows) {
			await connection.run(
				`INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, false, ?, ?, ?)`,
				[
					s.id,
					s.siteId ?? "site-1",
					s.visitorId,
					s.visitorId,
					BigInt(s.startedAt),
					BigInt(s.lastAt),
					BigInt(s.lastAt),
					s.entryPage,
					s.exitPage,
					s.source ?? "",
				],
			);
		}
	}

	return { connection, insertEvents, insertSessions };
}

describe("queryRetention (DuckDB)", () => {
	test("computes daily retention, omits unelapsed future buckets, and weights averageRetention accurately", async () => {
		const { connection, insertEvents } = await createTestDb();
		const d1 = Date.UTC(2026, 2, 1, 10); // 2026-03-01
		const d2 = Date.UTC(2026, 2, 2, 10); // 2026-03-02
		const d3 = Date.UTC(2026, 2, 3, 10); // 2026-03-03

		await insertEvents([
			// Cohort 2026-03-01: 4 users (u1, u2, u3, u4)
			{ visitorId: "u1", receivedAt: d1 },
			{ visitorId: "u2", receivedAt: d1 + 1000 },
			{ visitorId: "u3", receivedAt: d1 + 2000 },
			{ visitorId: "u4", receivedAt: d1 + 3000 },
			// Returns on 2026-03-02 (D1 for Mar 1): u1, u2 (2 of 4 = 50%)
			{ visitorId: "u1", receivedAt: d2 },
			{ visitorId: "u2", receivedAt: d2 + 1000 },
			// Returns on 2026-03-03 (D2 for Mar 1): u1 only (1 of 4 = 25%)
			{ visitorId: "u1", receivedAt: d3 },
			// Cohort 2026-03-02: 2 NEW users (u5, u6); u1/u2 already belonged to Mar 1!
			{ visitorId: "u5", receivedAt: d2 + 5000 },
			{ visitorId: "u6", receivedAt: d2 + 6000 },
			// Returns on 2026-03-03 (D1 for Mar 2): u5 (1 of 2 = 50%)
			{ visitorId: "u5", receivedAt: d3 + 5000 },
			// Cohort 2026-03-03: 3 NEW users (u7, u8, u9)
			{ visitorId: "u7", receivedAt: d3 + 10000 },
			{ visitorId: "u8", receivedAt: d3 + 11000 },
			{ visitorId: "u9", receivedAt: d3 + 12000 },
			// Another site must never leak into site-1
			{ siteId: "site-other", visitorId: "other-u", receivedAt: d1 },
		]);

		// Now is 2026-03-03 18:00 UTC -> Mar 4+ has NOT elapsed!
		const report = await queryRetention(
			connection,
			"memory",
			{
				siteId: "site-1",
				start: Date.UTC(2026, 2, 1),
				end: Date.UTC(2026, 2, 4),
				timezone: "UTC",
				identityMode: "browser",
				now: Date.UTC(2026, 2, 3, 18),
			},
			{
				interval: "day",
				maxBuckets: 7,
				cohortEvent: { kind: "any" },
				returnEvent: { kind: "any" },
			},
		);

		expect(report.interval).toBe("day");
		expect(report.maxBuckets).toBe(7);
		expect(report.identityMode).toBe("browser");
		expect(report.multiDayReliable).toBe(true);
		expect(report.totalCohorts).toBe(3);
		expect(report.totalUsers).toBe(9);
		expect(report.truncated).toBeUndefined();

		// Cohort 2026-03-01: D0, D1, D2 elapsed (D3..D7 omitted!)
		expect(report.cohorts[0]).toEqual({
			cohort: "2026-03-01",
			size: 4,
			buckets: [
				{ offset: 0, visitors: 4, rate: 100 },
				{ offset: 1, visitors: 2, rate: 50 },
				{ offset: 2, visitors: 1, rate: 25 },
			],
		});

		// Cohort 2026-03-02: D0, D1 elapsed (D2..D7 omitted!)
		expect(report.cohorts[1]).toEqual({
			cohort: "2026-03-02",
			size: 2,
			buckets: [
				{ offset: 0, visitors: 2, rate: 100 },
				{ offset: 1, visitors: 1, rate: 50 },
			],
		});

		// Cohort 2026-03-03: only D0 elapsed (D1..D7 omitted!)
		expect(report.cohorts[2]).toEqual({
			cohort: "2026-03-03",
			size: 3,
			buckets: [{ offset: 0, visitors: 3, rate: 100 }],
		});

		// Weighted averageRetention across ONLY eligible cohorts for each offset:
		// D0: (4+2+3)/(4+2+3) = 9/9 = 100%
		// D1: (2+1)/(4+2) = 3/6 = 50% (Mar 3 NOT included in denominator!)
		// D2: 1/4 = 25% (only Mar 1 eligible!)
		expect(report.averageRetention).toEqual([
			{ offset: 0, visitors: 9, eligibleUsers: 9, rate: 100 },
			{ offset: 1, visitors: 3, eligibleUsers: 6, rate: 50 },
			{ offset: 2, visitors: 1, eligibleUsers: 4, rate: 25 },
		]);
	});

	test("computes weekly cohorts on ISO Monday boundaries and monthly cohorts as YYYY-MM", async () => {
		const { connection, insertEvents } = await createTestDb();
		// 2026-03-02 is Monday; 2026-03-08 is Sunday (same ISO week!)
		// 2026-03-09 is Monday (next ISO week, W1)
		// 2026-03-16 is Monday (W2)
		await insertEvents([
			{ visitorId: "w1", receivedAt: Date.UTC(2026, 2, 4, 12) }, // Wed Mar 4 -> week 2026-03-02
			{ visitorId: "w2", receivedAt: Date.UTC(2026, 2, 8, 20) }, // Sun Mar 8 -> week 2026-03-02
			{ visitorId: "w1", receivedAt: Date.UTC(2026, 2, 10, 9) }, // Tue Mar 10 -> week 2026-03-09 (W1)
			{ visitorId: "w2", receivedAt: Date.UTC(2026, 2, 22, 9) }, // Sun Mar 22 -> week 2026-03-16 (W2)
			{ visitorId: "w1", receivedAt: Date.UTC(2026, 3, 5, 12) }, // Apr 5 -> month 2026-04 (M1)
			{ visitorId: "w3", receivedAt: Date.UTC(2026, 3, 12, 12) }, // Apr 12 -> month 2026-04 cohort
			{ visitorId: "w3", receivedAt: Date.UTC(2026, 4, 2, 12) }, // May 2 -> month 2026-05 (M1 for Apr)
		]);

		const weekly = await queryRetention(
			connection,
			"memory",
			{
				siteId: "site-1",
				start: Date.UTC(2026, 2, 1),
				end: Date.UTC(2026, 2, 16),
				timezone: "UTC",
				now: Date.UTC(2026, 2, 25),
			},
			{
				interval: "week",
				maxBuckets: 4,
				cohortEvent: { kind: "any" },
				returnEvent: { kind: "any" },
			},
		);

		expect(weekly.cohorts).toEqual([
			{
				cohort: "2026-03-02",
				size: 2,
				buckets: [
					{ offset: 0, visitors: 2, rate: 100 },
					{ offset: 1, visitors: 1, rate: 50 },
					{ offset: 2, visitors: 1, rate: 50 },
					{ offset: 3, visitors: 0, rate: 0 }, // week 2026-03-23 elapsed, 0 retained
				],
			},
		]);

		const monthly = await queryRetention(
			connection,
			"memory",
			{
				siteId: "site-1",
				start: Date.UTC(2026, 2, 1),
				end: Date.UTC(2026, 4, 1),
				timezone: "UTC",
				now: Date.UTC(2026, 4, 15), // May 2026
			},
			{
				interval: "month",
				maxBuckets: 3,
				cohortEvent: { kind: "any" },
				returnEvent: { kind: "any" },
			},
		);

		expect(monthly.cohorts).toEqual([
			{
				cohort: "2026-03",
				size: 2,
				buckets: [
					{ offset: 0, visitors: 2, rate: 100 },
					{ offset: 1, visitors: 1, rate: 50 },
					{ offset: 2, visitors: 0, rate: 0 },
				],
			},
			{
				cohort: "2026-04",
				size: 1,
				buckets: [
					{ offset: 0, visitors: 1, rate: 100 },
					{ offset: 1, visitors: 1, rate: 100 },
				],
			},
		]);
		// Weighted M1 average: (1 + 1) / (2 + 1) = 66.7%
		expect(monthly.averageRetention[1]).toEqual({
			offset: 1,
			visitors: 2,
			eligibleUsers: 3,
			rate: 66.7,
		});
	});

	test("supports custom cohort/return events, pageview pathnames, and goal definitions", async () => {
		const { connection, insertEvents } = await createTestDb();
		const goals: GoalDefinition[] = [
			{ id: "g-signup", name: "Signup", kind: "event", value: "Signup", customProps: { plan: "pro" } },
			{ id: "g-docs", name: "Docs", kind: "page", value: "/docs/*" },
		];
		const d1 = Date.UTC(2026, 5, 1, 10);
		const d2 = Date.UTC(2026, 5, 2, 10);

		await insertEvents([
			// u1: visits /docs/intro BEFORE signup on d1 (should NOT count as D0 return after signup),
			// then signs up pro on d1, then visits /docs/api on d2 -> retained on D1!
			{ visitorId: "u1", receivedAt: d1 - HOUR, name: "pageview", pathname: "/docs/intro" },
			{ visitorId: "u1", receivedAt: d1, name: "Signup", pathname: "/signup", props: { plan: "pro" } },
			{ visitorId: "u1", receivedAt: d2, name: "pageview", pathname: "/docs/api" },
			// u2: signs up pro on d1, also visits /docs/guide later on d1 (counts on D0!), never returns on d2
			{ visitorId: "u2", receivedAt: d1, name: "Signup", pathname: "/signup", props: { plan: "pro" } },
			{ visitorId: "u2", receivedAt: d1 + HOUR, name: "pageview", pathname: "/docs/guide" },
			// u3: signs up free (does NOT match g-signup plan=pro!)
			{ visitorId: "u3", receivedAt: d1, name: "Signup", pathname: "/signup", props: { plan: "free" } },
			{ visitorId: "u3", receivedAt: d2, name: "pageview", pathname: "/docs/api" },
		]);

		const report = await queryRetention(
			connection,
			"memory",
			{
				siteId: "site-1",
				start: Date.UTC(2026, 5, 1),
				end: Date.UTC(2026, 5, 2),
				timezone: "UTC",
				goalDefinitions: goals,
				now: Date.UTC(2026, 5, 2, 23),
			},
			{
				interval: "day",
				maxBuckets: 3,
				cohortEvent: { kind: "goal", goalId: "g-signup" },
				returnEvent: { kind: "goal", goalId: "g-docs" },
			},
		);

		expect(report.cohorts).toEqual([
			{
				cohort: "2026-06-01",
				size: 2, // only u1 & u2 matched plan=pro
				buckets: [
					{ offset: 0, visitors: 1, rate: 50 }, // only u2 visited /docs/* AFTER signup on d1
					{ offset: 1, visitors: 1, rate: 50 }, // u1 visited /docs/api on d2
				],
			},
		]);

		// Also test pageview with exact pathname + custom event return
		const pvReport = await queryRetention(
			connection,
			"memory",
			{
				siteId: "site-1",
				start: Date.UTC(2026, 5, 1),
				end: Date.UTC(2026, 5, 3),
				timezone: "UTC",
				now: Date.UTC(2026, 5, 2, 23),
			},
			{
				interval: "day",
				maxBuckets: 2,
				cohortEvent: { kind: "pageview", pathname: "/docs/intro" },
				returnEvent: { kind: "event", name: "Signup" },
			},
		);
		expect(pvReport.cohorts[0]).toEqual({
			cohort: "2026-06-01",
			size: 1,
			buckets: [
				{ offset: 0, visitors: 1, rate: 100 },
				{ offset: 1, visitors: 0, rate: 0 },
			],
		});
	});

	test("handles DST timezone boundaries accurately without calling DuckDB timezone()", async () => {
		const { connection, insertEvents } = await createTestDb();
		// America/New_York springs forward on 2026-03-08 02:00 EST -> 03:00 EDT (UTC-5 -> UTC-4).
		// 2026-03-08 04:30 UTC is 2026-03-07 23:30 EST (still March 7 local!)
		// 2026-03-09 03:30 UTC is 2026-03-08 23:30 EDT (still March 8 local -> D1!)
		// 2026-03-09 04:30 UTC is 2026-03-09 00:30 EDT (March 9 local -> D2!)
		await insertEvents([
			{ visitorId: "ny1", receivedAt: Date.UTC(2026, 2, 8, 4, 30) }, // local 2026-03-07 23:30 EST
			{ visitorId: "ny1", receivedAt: Date.UTC(2026, 2, 9, 3, 30) }, // local 2026-03-08 23:30 EDT (D1)
			{ visitorId: "ny1", receivedAt: Date.UTC(2026, 2, 9, 4, 30) }, // local 2026-03-09 00:30 EDT (D2)
		]);

		const scope = {
			siteId: "site-1",
			start: Date.UTC(2026, 2, 7, 5), // 2026-03-07 00:00 EST
			end: Date.UTC(2026, 2, 10, 4), // 2026-03-10 00:00 EDT
			timezone: "America/New_York",
			now: Date.UTC(2026, 2, 10, 12), // 2026-03-10 08:00 EDT
		};
		const req = {
			interval: "day" as const,
			maxBuckets: 4,
			cohortEvent: { kind: "any" as const },
			returnEvent: { kind: "any" as const },
		};

		// Verify SQL never calls per-row timezone() and never joins sessions without session filters
		const built = buildRetentionSQL("memory", scope, req, scope.now);
		expect(built.sql).not.toContain("timezone(");
		expect(built.sql).not.toContain("JOIN memory.sessions");

		const report = await queryRetention(connection, "memory", scope, req);
		expect(report.cohorts).toEqual([
			{
				cohort: "2026-03-07",
				size: 1,
				buckets: [
					{ offset: 0, visitors: 1, rate: 100 },
					{ offset: 1, visitors: 1, rate: 100 },
					{ offset: 2, visitors: 1, rate: 100 },
					{ offset: 3, visitors: 0, rate: 0 }, // Mar 10 elapsed
				],
			},
		]);
	});

	test("applies filters to cohort acquisition while tracking returns across any channel, and joins sessions only for entry/exit page filters", async () => {
		const { connection, insertEvents, insertSessions } = await createTestDb();
		const d1 = Date.UTC(2026, 4, 1, 10);
		const d2 = Date.UTC(2026, 4, 2, 10);

		await insertEvents([
			// u1 acquired via Google with entry_page /landing, returns Direct next day
			{ visitorId: "u1", sessionId: "s1", receivedAt: d1, source: "Google", pathname: "/landing" },
			{ visitorId: "u1", sessionId: "s2", receivedAt: d2, source: "", pathname: "/app" },
			// u2 acquired Direct with entry_page /blog, returns next day
			{ visitorId: "u2", sessionId: "s3", receivedAt: d1, source: "", pathname: "/blog" },
			{ visitorId: "u2", sessionId: "s4", receivedAt: d2, source: "", pathname: "/app" },
		]);
		await insertSessions([
			{ id: "s1", visitorId: "u1", startedAt: d1, lastAt: d1, entryPage: "/landing", exitPage: "/landing", source: "Google" },
			{ id: "s2", visitorId: "u1", startedAt: d2, lastAt: d2, entryPage: "/app", exitPage: "/app" },
			{ id: "s3", visitorId: "u2", startedAt: d1, lastAt: d1, entryPage: "/blog", exitPage: "/blog" },
			{ id: "s4", visitorId: "u2", startedAt: d2, lastAt: d2, entryPage: "/app", exitPage: "/app" },
		]);

		const sourceScope = {
			siteId: "site-1",
			start: Date.UTC(2026, 4, 1),
			end: Date.UTC(2026, 4, 3),
			timezone: "UTC",
			filters: [{ dimension: "source" as const, operator: "is" as const, values: ["Google"] }],
			now: Date.UTC(2026, 4, 3),
		};
		const req = {
			interval: "day" as const,
			maxBuckets: 2,
			cohortEvent: { kind: "any" as const },
			returnEvent: { kind: "any" as const },
		};
		expect(buildRetentionSQL("memory", sourceScope, req, sourceScope.now).sql).not.toContain("JOIN memory.sessions");

		const sourceReport = await queryRetention(connection, "memory", sourceScope, req);
		expect(sourceReport.cohorts).toEqual([
			{
				cohort: "2026-05-01",
				size: 1,
				buckets: [
					{ offset: 0, visitors: 1, rate: 100 },
					{ offset: 1, visitors: 1, rate: 100 }, // Direct return STILL counts!
					{ offset: 2, visitors: 0, rate: 0 },
				],
			},
		]);

		const entryScope = {
			...sourceScope,
			filters: [{ dimension: "entry_page" as const, operator: "is" as const, values: ["/landing"] }],
		};
		expect(buildRetentionSQL("memory", entryScope, req, entryScope.now).sql).toContain("JOIN memory.sessions");
		const entryReport = await queryRetention(connection, "memory", entryScope, req);
		expect(entryReport.totalUsers).toBe(1);
		expect(entryReport.cohorts[0]?.buckets[1]?.visitors).toBe(1);
	});

	test("sets multiDayReliable flag from identityMode and truncates at 90 most recent cohorts", async () => {
		const { connection, insertEvents } = await createTestDb();
		const base = Date.UTC(2026, 0, 1, 12);
		// Insert 95 distinct daily cohorts (Jan 1 .. Apr 5)
		const events: EventRow[] = [];
		for (let i = 0; i < 95; i++) {
			events.push({ visitorId: `v-${i}`, receivedAt: base + i * DAY });
		}
		await insertEvents(events);

		const cookieless = await queryRetention(
			connection,
			"memory",
			{
				siteId: "site-1",
				start: Date.UTC(2026, 0, 1),
				end: base + 96 * DAY,
				timezone: "UTC",
				identityMode: "cookieless",
				now: base + 100 * DAY,
			},
			{
				interval: "day",
				maxBuckets: 3,
				cohortEvent: { kind: "any" },
				returnEvent: { kind: "any" },
			},
		);

		expect(cookieless.identityMode).toBe("cookieless");
		expect(cookieless.multiDayReliable).toBe(false);
		expect(cookieless.truncated).toBe(true);
		expect(cookieless.totalCohorts).toBe(90);
		expect(cookieless.cohorts).toHaveLength(90);
		// Keeps the 90 MOST RECENT cohorts (days 5..94 -> 2026-01-06 .. 2026-04-05)
		expect(cookieless.cohorts[0]?.cohort).toBe("2026-01-06");
		expect(cookieless.cohorts[89]?.cohort).toBe("2026-04-05");
	});

	test("handles empty results, zero-return custom events, includeImported=false, and year boundaries", async () => {
		const { connection, insertEvents } = await createTestDb();

		// Empty database returns clean empty RetentionReport
		const empty = await queryRetention(
			connection,
			"memory",
			{
				siteId: "site-1",
				start: Date.UTC(2025, 11, 1),
				end: Date.UTC(2026, 1, 1),
				timezone: "UTC",
				now: Date.UTC(2026, 2, 1),
			},
			{
				interval: "month",
				maxBuckets: 6,
				cohortEvent: { kind: "any" },
				returnEvent: { kind: "any" },
			},
		);
		expect(empty).toEqual({
			interval: "month",
			maxBuckets: 6,
			totalCohorts: 0,
			totalUsers: 0,
			averageRetention: [],
			cohorts: [],
			identityMode: "cookieless",
			multiDayReliable: false,
		});

		// Insert native & imported events across Dec 2025 -> Jan 2026 year boundary
		await insertEvents([
			{ visitorId: "dec1", receivedAt: Date.UTC(2025, 11, 31, 12), sourceId: "native" },
			{ visitorId: "dec1", receivedAt: Date.UTC(2026, 0, 15, 12), sourceId: "native" },
			{ visitorId: "imp1", receivedAt: Date.UTC(2025, 11, 31, 14), sourceId: "ce-import" },
		]);

		// Cross-year monthly with includeImported=false excludes ce-import
		const nativeOnly = await queryRetention(
			connection,
			"memory",
			{
				siteId: "site-1",
				start: Date.UTC(2025, 11, 1),
				end: Date.UTC(2026, 0, 1),
				timezone: "UTC",
				includeImported: false,
				now: Date.UTC(2026, 0, 20),
			},
			{
				interval: "month",
				maxBuckets: 3,
				cohortEvent: { kind: "any" },
				returnEvent: { kind: "any" },
			},
		);
		expect(nativeOnly.cohorts).toEqual([
			{
				cohort: "2025-12",
				size: 1,
				buckets: [
					{ offset: 0, visitors: 1, rate: 100 },
					{ offset: 1, visitors: 1, rate: 100 },
				],
			},
		]);

		// Custom returnEvent that nobody ever triggered still emits cohort with 0% across elapsed buckets
		const zeroReturns = await queryRetention(
			connection,
			"memory",
			{
				siteId: "site-1",
				start: Date.UTC(2025, 11, 1),
				end: Date.UTC(2026, 0, 1),
				timezone: "UTC",
				now: Date.UTC(2026, 0, 20),
			},
			{
				interval: "month",
				maxBuckets: 2,
				cohortEvent: { kind: "any" },
				returnEvent: { kind: "event", name: "NeverHappened" },
			},
		);
		expect(zeroReturns.cohorts).toEqual([
			{
				cohort: "2025-12",
				size: 2,
				buckets: [
					{ offset: 0, visitors: 0, rate: 0 },
					{ offset: 1, visitors: 0, rate: 0 },
				],
			},
		]);
		expect(zeroReturns.averageRetention).toEqual([
			{ offset: 0, visitors: 0, eligibleUsers: 2, rate: 0 },
			{ offset: 1, visitors: 0, eligibleUsers: 2, rate: 0 },
		]);
	});

	test("DST fall-back 25-hour day does not truncate final-hour return events and shares one localTimestampSQL", async () => {
		const { connection, insertEvents } = await createTestDb();
		// America/New_York falls back on 2026-11-01 (25-hour day: 04:00 UTC -> Nov 2 05:00 UTC).
		// Nov 2 local runs from 2026-11-02 05:00 UTC to 2026-11-03 05:00 UTC.
		// With narrow cohort window [Nov 1 04:00 UTC, Nov 1 04:05 UTC) and maxBuckets=1,
		// old returnEnd = Nov 1 04:05 + 48h = Nov 3 04:05 UTC -> truncated Nov 2 23:30 EST (Nov 3 04:30 UTC)!
		await insertEvents([
			{ visitorId: "dst-u1", receivedAt: Date.UTC(2026, 10, 1, 4, 2) }, // 2026-11-01 00:02 EDT (D0)
			{ visitorId: "dst-u1", receivedAt: Date.UTC(2026, 10, 3, 4, 30) }, // 2026-11-02 23:30 EST (D1!)
		]);

		const scope = {
			siteId: "site-1",
			start: Date.UTC(2026, 10, 1, 4, 0),
			end: Date.UTC(2026, 10, 1, 4, 5),
			timezone: "America/New_York",
			now: Date.UTC(2026, 10, 4, 12, 0),
		};
		const req = {
			interval: "day" as const,
			maxBuckets: 1,
			cohortEvent: { kind: "any" as const },
			returnEvent: { kind: "any" as const },
		};

		const built = buildRetentionSQL("memory", scope, req, scope.now);
		// Both cohort_base and return_activity share the exact same localTimestampSQL expression.
		const matches = built.sql.match(/make_timestamp\(\(e\.received_at\+[^)]+\)\*1000\)/g) ?? [];
		expect(matches.length).toBe(2);
		expect(matches[0]).toBe(matches[1]);

		const report = await queryRetention(connection, "memory", scope, req);
		expect(report.cohorts).toEqual([
			{
				cohort: "2026-11-01",
				size: 1,
				buckets: [
					{ offset: 0, visitors: 1, rate: 100 },
					{ offset: 1, visitors: 1, rate: 100 },
				],
			},
		]);

		// Over-100-year range is rejected before generating excessive offset segments.
		expect(() =>
			buildRetentionSQL(
				"memory",
				{ ...scope, start: 0, end: 150 * 366 * DAY },
				req,
				150 * 366 * DAY,
			),
		).toThrow("100 years");
	});
});
