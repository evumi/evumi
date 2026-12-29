import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import type { GoalDefinition, Receipt, ReportDimension, ReportRequest } from "@evumi/shared";
import { buildPrunedTableSources } from "./cold-tier";
import { AnalyticsStore } from "./index";
import { ensureSessionRollup, rollupFieldExpr } from "./rollup";

function makeReceipt(overrides: Partial<Receipt> & { id: string; receivedAt: number }): Receipt {
	return {
		sequence: "1",
		teamId: "team-rollup",
		siteId: "site-rollup",
		visitorId: "v-1",
		previousVisitorId: "v-0",
		name: "pageview",
		hostname: "example.com",
		pathname: "/home",
		referrer: "https://www.google.com/search?q=evumi",
		source: "Google",
		props: {},
		interactive: true,
		scrollDepth: null,
		engagementTime: 0,
		trackerVersion: 1,
		utmSource: "",
		utmMedium: "",
		utmCampaign: "",
		utmContent: "",
		utmTerm: "",
		browser: "Chrome",
		os: "Mac",
		device: "Desktop",
		country: "US",
		region: "CA",
		city: "San Francisco",
		latitude: 37.8,
		longitude: -122.4,
		revenue: null,
		...overrides,
	} as Receipt;
}

describe("session rollup exact parity and lifecycle", () => {
	test("matches raw queries across multi-hour, multi-visitor, boundary, DST, filters, incremental ingest, cold archive, and delete", async () => {
		const dir = mkdtempSync(join(tmpdir(), "evumi-rollup-test-"));
		const teamId = "team-rollup";
		const siteId = "site-rollup";
		const alias = `t_${createHash("sha256").update(teamId).digest("hex")}`;
		const dayMs = 86_400_000;
		// Include US spring-forward DST transition (2026-03-08) inside a 14-day window.
		const rangeStart = Date.UTC(2026, 2, 1, 5, 0, 0); // 2026-03-01 00:00 EST
		const rangeEnd = Date.UTC(2026, 2, 15, 4, 0, 0); // 2026-03-15 00:00 EDT

		try {
			// Initialize schema via AnalyticsStore
			let store = await AnalyticsStore.open(dir, { memoryLimit: "256MB", maxAttached: 4 });
			await store.ingest({
				id: crypto.randomUUID(),
				teamId,
				events: [makeReceipt({ id: "seed-0", receivedAt: rangeStart + 60_000, visitorId: "seed-vis" })],
			});
			await store.close();

			// Seed 2,400 sessions (crossing MIN_SESSIONS_FOR_ROLLUP=2000), including:
			// - normal single-hour sessions
			// - multi-hour sessions crossing UTC hour and local midnight
			// - multi-visitor sessions (visitor hash rotating across UTC midnight)
			// - boundary sessions straddling BOTH rangeStart and rangeEnd (sharing a visitor with an interior session!)
			// - engagement events with scroll_depth & engagement_time
			const inst = await DuckDBInstance.create(join(dir, `${alias}.duckdb`), { threads: "2" });
			const c = await inst.connect();
			const n = 2_400;
			const span = rangeEnd - rangeStart - 3_600_000;
			await c.run(`
				CREATE TEMP TABLE s AS
				SELECT i,
					'ses-' || i AS id,
					'vis-' || (i % 1500) AS v1,
					CASE WHEN i % 25 = 0 THEN 'vis-rot-' || i ELSE 'vis-' || (i % 1500) END AS v2,
					${rangeStart + 1_800_000}::BIGINT + ((i * ${span}) // ${n})::BIGINT AS started,
					CASE WHEN i % 10 = 0 THEN 4_200_000 ELSE 120_000 END AS dur_ms
				FROM range(${n}) t(i)
			`);
			await c.run(`
				INSERT INTO sessions BY NAME
				SELECT id, '${siteId}' site_id, v1 visitor_id, v2 latest_visitor_id,
					started started_at, started + dur_ms last_at, started + dur_ms last_behavior_at,
					2 pageviews, 2 events, (i % 4 = 0) is_bounce,
					'/p/' || (i % 20) entry_page, '/p/' || ((i + 1) % 20) exit_page,
					(['', 'Google', 'bing.com', 'twitter.com', 'newsletter'])[i % 5 + 1] AS "source"
				FROM s
			`);
			await c.run(`
				INSERT INTO events BY NAME
				SELECT 'e-' || s.i || '-0' id, '${siteId}' site_id, s.started received_at, 1::BIGINT AS "sequence",
					s.v1 visitor_id, s.id session_id, 'pageview' AS "name", 'example.com' hostname,
					'/p/' || (s.i % 20) pathname, '{}'::JSON props, true interactive,
					CASE WHEN s.i % 5 = 1 THEN 'https://www.google.com/search' ELSE '' END referrer,
					(['', 'Google', 'bing.com', 'twitter.com', 'newsletter'])[s.i % 5 + 1] AS "source",
					'' utm_source, CASE WHEN s.i % 5 = 4 THEN 'email' ELSE '' END utm_medium,
					CASE WHEN s.i % 3 = 0 THEN 'spring' ELSE '' END utm_campaign,
					'' utm_content, '' utm_term,
					(['Chrome', 'Safari', 'Firefox', 'Edge'])[s.i % 4 + 1] browser,
					'120' browser_version,
					(['Mac', 'Windows', 'iOS', 'Linux'])[s.i % 4 + 1] os,
					'14' os_version,
					(['Desktop', 'Mobile', 'Tablet'])[s.i % 3 + 1] device,
					(['US', 'CN', 'DE', 'GB', 'JP'])[s.i % 5 + 1] country,
					'R' || (s.i % 10) region, 'City' || (s.i % 15) city,
					37.5 latitude, -122.1 longitude, NULL scroll_depth, 0 engagement_time
				FROM s
				UNION ALL
				SELECT 'e-' || s.i || '-1' id, '${siteId}' site_id, s.started + s.dur_ms received_at, 2::BIGINT AS "sequence",
					s.v2 visitor_id, s.id session_id, CASE WHEN s.i % 7 = 0 THEN 'Signup' ELSE 'pageview' END AS "name",
					'example.com' hostname, '/p/' || ((s.i + 1) % 20) pathname, '{}'::JSON props, true interactive,
					CASE WHEN s.i % 5 = 1 THEN 'https://www.google.com/search' ELSE '' END referrer,
					(['', 'Google', 'bing.com', 'twitter.com', 'newsletter'])[s.i % 5 + 1] AS "source",
					'' utm_source, CASE WHEN s.i % 5 = 4 THEN 'email' ELSE '' END utm_medium,
					CASE WHEN s.i % 3 = 0 THEN 'spring' ELSE '' END utm_campaign,
					'' utm_content, '' utm_term,
					(['Chrome', 'Safari', 'Firefox', 'Edge'])[s.i % 4 + 1] browser,
					'120' browser_version,
					(['Mac', 'Windows', 'iOS', 'Linux'])[s.i % 4 + 1] os,
					'14' os_version,
					(['Desktop', 'Mobile', 'Tablet'])[s.i % 3 + 1] device,
					(['US', 'CN', 'DE', 'GB', 'JP'])[s.i % 5 + 1] country,
					'R' || (s.i % 10) region, 'City' || (s.i % 15) city,
					37.5 latitude, -122.1 longitude, NULL scroll_depth, 0 engagement_time
				FROM s
				UNION ALL
				SELECT 'e-' || s.i || '-eng' id, '${siteId}' site_id, s.started + 60_000 received_at, 3::BIGINT AS "sequence",
					s.v1 visitor_id, s.id session_id, 'engagement' AS "name", 'example.com' hostname,
					'/p/' || (s.i % 20) pathname, '{}'::JSON props, false interactive,
					'' referrer, '' AS "source", '' utm_source, '' utm_medium, '' utm_campaign, '' utm_content, '' utm_term,
					'Chrome' browser, '120' browser_version, 'Mac' os, '14' os_version, 'Desktop' device,
					'US' country, 'R0' region, 'City0' city, 37.5 latitude, -122.1 longitude,
					80 scroll_depth, 12_000 engagement_time
				FROM s WHERE s.i % 5 = 0
			`);
			// Insert two boundary sessions: one straddling rangeStart (sharing visitor 'vis-0' with interior!) and one straddling rangeEnd.
			await c.run(`
				INSERT INTO sessions (id, site_id, visitor_id, latest_visitor_id, started_at, last_at, last_behavior_at, pageviews, events, is_bounce, entry_page, exit_page, source) VALUES
				('ses-b-start', '${siteId}', 'vis-0', 'vis-0', ${rangeStart - 300_000}, ${rangeStart + 300_000}, ${rangeStart + 300_000}, 2, 2, false, '/p/0', '/p/1', 'Google'),
				('ses-b-end', '${siteId}', 'vis-end-uniq', 'vis-end-uniq', ${rangeEnd - 300_000}, ${rangeEnd + 300_000}, ${rangeEnd + 300_000}, 2, 2, true, '/p/2', '/p/3', 'bing.com')
			`);
			await c.run(`
				INSERT INTO events BY NAME
				SELECT 'eb-s0' id, '${siteId}' site_id, ${rangeStart - 300_000}::BIGINT received_at, 1::BIGINT AS "sequence", 'vis-0' visitor_id, 'ses-b-start' session_id, 'pageview' AS "name", 'example.com' hostname, '/p/0' pathname, '{}'::JSON props, true interactive, 'https://www.google.com/search' referrer, 'Google' AS "source", '' utm_source, '' utm_medium, '' utm_campaign, '' utm_content, '' utm_term, 'Chrome' browser, '120' browser_version, 'Mac' os, '14' os_version, 'Desktop' device, 'US' country, 'R0' region, 'City0' city, 37.5 latitude, -122.1 longitude, NULL scroll_depth, 0 engagement_time
				UNION ALL
				SELECT 'eb-s1', '${siteId}', ${rangeStart + 300_000}::BIGINT, 2::BIGINT, 'vis-0', 'ses-b-start', 'pageview', 'example.com', '/p/1', '{}'::JSON, true, 'https://www.google.com/search', 'Google', '', '', '', '', '', 'Chrome', '120', 'Mac', '14', 'Desktop', 'US', 'R0', 'City0', 37.5, -122.1, NULL, 0
				UNION ALL
				SELECT 'eb-e0', '${siteId}', ${rangeEnd - 300_000}::BIGINT, 1::BIGINT, 'vis-end-uniq', 'ses-b-end', 'pageview', 'example.com', '/p/2', '{}'::JSON, true, '', 'bing.com', '', '', '', '', '', 'Safari', '120', 'iOS', '14', 'Mobile', 'DE', 'R1', 'City1', 37.5, -122.1, NULL, 0
				UNION ALL
				SELECT 'eb-e1', '${siteId}', ${rangeEnd + 300_000}::BIGINT, 2::BIGINT, 'vis-end-uniq', 'ses-b-end', 'pageview', 'example.com', '/p/3', '{}'::JSON, true, '', 'bing.com', '', '', '', '', '', 'Safari', '120', 'iOS', '14', 'Mobile', 'DE', 'R1', 'City1', 37.5, -122.1, NULL, 0
			`);
			c.closeSync();
			inst.closeSync();

			store = await AnalyticsStore.open(dir, { memoryLimit: "256MB", maxAttached: 4 });
			const baseQ: ReportRequest = {
				teamId,
				siteId,
				start: rangeStart,
				end: rangeEnd,
				timezone: "America/New_York",
				interval: "day",
			};

			// Compute exact raw reference by wrapping connection.runAndReadAll (forces raw path without rollup!)
			const rawConn = (store as any).connection;
			const origRun = rawConn.runAndReadAll;
			rawConn.runAndReadAll = (...args: any[]) => origRun.apply(rawConn, args);

			const rawCard = await store.overviewCard(baseQ);
			const rawTotals = await store.overviewTotals(baseQ);
			const rawFilteredCard = await store.overviewCard({
				...baseQ,
				filters: [
					{ dimension: "country", operator: "is", values: ["US", "DE"] },
					{ dimension: "channel", operator: "is", values: ["Organic Search"] },
				],
			});
			const dims: ReportDimension[] = ["source", "channel", "country", "browser", "os", "device", "entry_page", "exit_page", "referrer", "city", "page"];
			const rawBreakdowns = new Map<ReportDimension, Awaited<ReturnType<AnalyticsStore["breakdown"]>>>();
			for (const d of dims) {
				rawBreakdowns.set(d, await store.breakdown(baseQ, d, 20));
			}

			// Restore unpatched connection → activates rollup materialization & fast path!
			rawConn.runAndReadAll = origRun;
			(store as any).totalsCache.clear();
			(store as any).coalescedBreakdowns.clear();

			const [rollupCard, rollupSrc, rollupCty, rollupBrw, rollupPage] = await Promise.all([
				store.overviewCard(baseQ),
				store.breakdown(baseQ, "source", 20),
				store.breakdown(baseQ, "country", 20),
				store.breakdown(baseQ, "browser", 20),
				store.breakdown(baseQ, "page", 20),
			]);
			expect((store as any).rollupStates.get(alias)?.ready).toBe(true);
			expect(rollupCard).toEqual(rawCard);
			expect(rollupSrc).toEqual(rawBreakdowns.get("source")!);
			expect(rollupCty).toEqual(rawBreakdowns.get("country")!);
			expect(rollupBrw).toEqual(rawBreakdowns.get("browser")!);
			expect(rollupPage).toEqual(rawBreakdowns.get("page")!);

			// Verify two-stage fastPageBreakdown matches native('page') (triggered via bounceRate sort) row-for-row!
			const nativePageAll = await store.breakdown(baseQ, "page", 25, "", 0, { sort: "bounceRate", direction: "desc" });
			const nativeByName = new Map(nativePageAll.rows.map((r) => [r.name, r]));
			for (const row of rollupPage.rows) {
				expect(row).toEqual(nativeByName.get(row.name)!);
			}

			const rollupTotals = await store.overviewTotals({ ...baseQ, end: rangeEnd });
			expect(rollupTotals).toEqual(rawTotals);

			const rollupFilteredCard = await store.overviewCard({
				...baseQ,
				filters: [
					{ dimension: "country", operator: "is", values: ["US", "DE"] },
					{ dimension: "channel", operator: "is", values: ["Organic Search"] },
				],
			});
			expect(rollupFilteredCard).toEqual(rawFilteredCard);

			// Standalone rollupBreakdown calls for all other session dimensions
			for (const d of ["channel", "os", "device", "entry_page", "exit_page", "referrer", "city"] as ReportDimension[]) {
				const got = await store.breakdown(baseQ, d, 20);
				expect(got).toEqual(rawBreakdowns.get(d)!);
			}

			// Hourly interval across DST spring-forward day!
			const dstQ: ReportRequest = {
				teamId,
				siteId,
				start: Date.UTC(2026, 2, 8, 5, 0, 0),
				end: Date.UTC(2026, 2, 9, 4, 0, 0),
				timezone: "America/New_York",
				interval: "hour",
			};
			const rollupHourly = await store.overviewCard(dstQ);
			rawConn.runAndReadAll = (...args: any[]) => origRun.apply(rawConn, args);
			(store as any).totalsCache.clear();
			const rawHourly = await store.overviewCard(dstQ);
			rawConn.runAndReadAll = origRun;
			expect(rollupHourly).toEqual(rawHourly);

			// Incremental ingestMany: add a new session + extend it + add a second session
			await store.ingest({
				id: crypto.randomUUID(),
				teamId,
				events: [
					makeReceipt({ id: "inc-1", receivedAt: rangeStart + 3 * dayMs, visitorId: "vis-inc-1", pathname: "/inc-a", source: "Reddit" }),
					makeReceipt({ id: "inc-2", receivedAt: rangeStart + 3 * dayMs + 30_000, visitorId: "vis-inc-1", pathname: "/inc-b", source: "Reddit" }),
					makeReceipt({ id: "inc-3", receivedAt: rangeStart + 4 * dayMs, visitorId: "vis-inc-2", pathname: "/inc-c", source: "GitHub" }),
				],
			});
			const afterIncRollup = await store.overviewCard(baseQ);
			expect(afterIncRollup.visitors).toBe(rawCard.visitors! + 2);
			expect(afterIncRollup.visits).toBe(rawCard.visits! + 2);
			expect(afterIncRollup.pageviews).toBe(rawCard.pageviews! + 3);
			rawConn.runAndReadAll = (...args: any[]) => origRun.apply(rawConn, args);
			(store as any).totalsCache.clear();
			const afterIncRaw = await store.overviewCard(baseQ);
			rawConn.runAndReadAll = origRun;
			expect(afterIncRollup).toEqual(afterIncRaw);

			// Cold archiving preserves rollup & maintains 100% parity!
			const archived = await store.archiveColdDays(teamId, { hotRetentionDays: 3, now: rangeEnd + dayMs, maxDaysPerRun: 30 });
			expect(archived.archivedEvents).toBeGreaterThan(0);
			// C3 + C4: Immediately after cold archiving (before any report read!), ingest:
			// (a) an extra pageview extending an existing non-latest hot session (same session_count & max_last_at!)
			// (b) a zero-revenue payment webhook attached to that active session (must dirty rollup!)
			const hotBaseTs = rangeEnd - 2 * dayMs;
			await store.ingest({
				id: crypto.randomUUID(),
				teamId,
				events: [
					makeReceipt({ id: "post-arch-1", receivedAt: hotBaseTs, visitorId: "vis-post-arch", pathname: "/hot-1", source: "Direct" }),
				],
			});
			await store.ingest({
				id: crypto.randomUUID(),
				teamId,
				events: [
					makeReceipt({ id: "post-arch-2", receivedAt: hotBaseTs + 20_000, visitorId: "vis-post-arch", pathname: "/hot-2", source: "Direct" }),
					makeReceipt({
						id: "post-arch-wh",
						receivedAt: hotBaseTs + 40_000,
						visitorId: "vis-post-arch",
						name: "SubscriptionCreated",
						pathname: "",
						source: "Direct",
						interactive: false,
						paymentWebhook: true,
						revenue: null,
						origin: { at: hotBaseTs, visitorIds: ["vis-post-arch"] },
					}),
				],
			});
			expect((store as any).rollupStates.get(alias)?.ready).toBe(true);
			const afterColdRollup = await store.overviewCard(baseQ);
			rawConn.runAndReadAll = (...args: any[]) => origRun.apply(rawConn, args);
			(store as any).totalsCache.clear();
			const afterColdRaw = await store.overviewCard(baseQ);
			rawConn.runAndReadAll = origRun;
			expect(afterColdRollup).toEqual(afterColdRaw);
			const afterColdSource = await store.breakdown(baseQ, "source", 20);
			rawConn.runAndReadAll = (...args: any[]) => origRun.apply(rawConn, args);
			(store as any).totalsCache.clear();
			const afterColdRawSource = await store.breakdown(baseQ, "source", 20);
			rawConn.runAndReadAll = origRun;
			expect(afterColdSource).toEqual(afterColdRawSource);

			// Delete site drops rollup and returns empty cleanly
			await store.deleteSiteData(teamId, siteId);
			const afterDelete = await store.overviewCard(baseQ);
			expect(afterDelete.visitors).toBe(0);
			expect(afterDelete.visits).toBe(0);

			await store.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("cold-tier schema evolution across multiple partitions keeps real column values without crashing", async () => {
		const dir = mkdtempSync(join(tmpdir(), "evumi-cold-schema-"));
		const teamId = "team-schema";
		const siteId = "site-schema";
		const alias = `t_${createHash("sha256").update(teamId).digest("hex")}`;
		const dayMs = 86_400_000;
		const day10 = Date.UTC(2026, 2, 1, 12, 0, 0);
		const day9 = day10 + dayMs;
		const now = day10 + 15 * dayMs;
		try {
			const store = await AnalyticsStore.open(dir, { memoryLimit: "256MB", maxAttached: 4 });
			await store.ingest({
				id: crypto.randomUUID(),
				teamId,
				events: [makeReceipt({ id: "d10-1", teamId, siteId, receivedAt: day10, visitorId: "v1", pathname: "/old" })],
			});
			const arch1 = await store.archiveColdDays(teamId, { hotRetentionDays: 2, now, maxDaysPerRun: 30 });
			expect(arch1.archivedEvents).toBe(1);

			// Simulate schema evolution: add a new column with DEFAULT 'v2' before archiving a second day!
			const conn = (store as any).connection;
			await conn.run(`ALTER TABLE ${alias}.main.events ADD COLUMN future_tag VARCHAR DEFAULT 'v2'`);
			await store.ingest({
				id: crypto.randomUUID(),
				teamId,
				events: [makeReceipt({ id: "d9-1", teamId, siteId, receivedAt: day9, visitorId: "v2", pathname: "/new" })],
			});
			await conn.run(`UPDATE ${alias}.main.events SET future_tag='custom' WHERE id='d9-1'`);
			const arch2 = await store.archiveColdDays(teamId, { hotRetentionDays: 2, now, maxDaysPerRun: 30 });
			expect(arch2.archivedEvents).toBe(1);

			// Query across BOTH cold partitions via tiered view: old row gets default 'v2', new row preserves 'custom'!
			const both = (await conn.runAndReadAll(`SELECT id, future_tag FROM ${alias}.tiered.events ORDER BY id`)).getRowObjectsJson() as Array<{ id: string; future_tag: string }>;
			expect(both).toEqual([
				{ id: "d10-1", future_tag: "v2" },
				{ id: "d9-1", future_tag: "custom" },
			]);

			// Pruned query hitting ONLY the newer partition must ALSO preserve 'custom' (never overwrite with default)!
			const pruned = buildPrunedTableSources(alias, (store as any).coldMeta.get(alias), day9 - 1000, day9 + 1000, siteId);
			expect(pruned?.events).toBeTruthy();
			const onlyNew = (await conn.runAndReadAll(`SELECT id, future_tag FROM ${pruned!.events} WHERE id='d9-1'`)).getRowObjectsJson() as Array<{ id: string; future_tag: string }>;
			expect(onlyNew).toEqual([{ id: "d9-1", future_tag: "custom" }]);

			await store.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("mixed scroll + traffic goal filter does not double-count visits or duration", async () => {
		const dir = mkdtempSync(join(tmpdir(), "evumi-goal-mix-"));
		const teamId = "team-goal-mix";
		const siteId = "site-goal-mix";
		const t0 = Date.UTC(2026, 2, 10, 10, 0, 0);
		try {
			const store = await AnalyticsStore.open(dir, { memoryLimit: "256MB", maxAttached: 4 });
			await store.ingest({
				id: crypto.randomUUID(),
				teamId,
				events: [
					makeReceipt({ id: "g-pv1", teamId, siteId, receivedAt: t0, visitorId: "vg1", pathname: "/pricing" }),
					makeReceipt({ id: "g-pv2", teamId, siteId, receivedAt: t0 + 60_000, visitorId: "vg1", pathname: "/checkout" }),
					makeReceipt({ id: "g-eng", teamId, siteId, receivedAt: t0 + 30_000, visitorId: "vg1", name: "engagement", pathname: "/pricing", interactive: false, scrollDepth: 80, engagementTime: 5000 }),
				],
			});
			const goalDefinitions: GoalDefinition[] = [
				{ id: "g-scroll", name: "Deep Scroll", kind: "page", value: "/pricing", scrollThreshold: 50 },
				{ id: "g-page", name: "Pricing", kind: "page", value: "/pricing" },
			];
			const q: ReportRequest = {
				teamId,
				siteId,
				start: t0 - 3_600_000,
				end: t0 + 3_600_000,
				timezone: "UTC",
				interval: "day",
				goalDefinitions,
				filters: [{ dimension: "goal", operator: "is", values: ["g-scroll", "g-page"] }],
			};
			const card = await store.overviewCard(q);
			expect(card.visitors).toBe(1);
			expect(card.visits).toBe(1);
			expect(card.visitDuration).toBe(60);
			expect(card.series[0]?.visits).toBe(1);
			expect(card.series[0]?.visitDuration).toBe(60);

			const src = await store.breakdown(q, "source", 9);
			expect(src.rows[0]?.visitors).toBe(1);
			expect(src.rows[0]?.visitDuration).toBe(60);

			await store.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("visits spanning the release that began storing native channels keep the rollup usable", async () => {
		const instance = await DuckDBInstance.create(":memory:");
		const conn = await instance.connect();
		try {
			await conn.run("ATTACH ':memory:' AS t");
			const text = ["site_id", "session_id", "visitor_id", "name", "source_id", "source", "referrer", "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "browser", "browser_version", "os", "os_version", "device", "country", "region", "city", "acquisition_channel"];
			await conn.run(`CREATE TABLE t.main.events (received_at BIGINT, ${text.map((c) => `${c} VARCHAR`).join(",")})`);
			await conn.run("CREATE TABLE t.main.sessions (id VARCHAR, site_id VARCHAR, visitor_id VARCHAR, started_at BIGINT, last_at BIGINT, last_behavior_at BIGINT, is_bounce BOOLEAN, entry_page VARCHAR, exit_page VARCHAR, source VARCHAR, import_id VARCHAR)");
			await conn.run("INSERT INTO t.main.sessions SELECT 's' || i, 'site', 'v' || i, 0, 1000, 1000, false, '/', '/', 'Google', NULL FROM range(2000) r(i)");
			// Every visit: first event written by the old release (NULL channel), second by the new one.
			await conn.run(`INSERT INTO t.main.events BY NAME SELECT k * 1000 AS received_at, 'site' AS site_id, 's' || i AS session_id, 'v' || i AS visitor_id, 'pageview' AS name, 'native' AS source_id,
				'Google' AS source, '' AS referrer, '' AS utm_source, '' AS utm_medium, '' AS utm_campaign, '' AS utm_content, '' AS utm_term, 'Chrome' AS browser, 'Mac' AS os, 'Desktop' AS device, 'US' AS country,
				CASE WHEN k = 1 THEN 'Organic Search' END AS acquisition_channel FROM range(2000) r(i), range(2) x(k)`);
			expect(await ensureSessionRollup(conn, "t", "t.main")).toMatchObject({ ready: true, hasMixedAttr: false });
			const channels = async () => (await conn.runAndReadAll(`SELECT DISTINCT ${rollupFieldExpr("channel")} FROM t.rollup.session_facts sf`)).getRows().flat();
			expect(await channels()).toEqual(["Organic Search"]);

			// A database the previous version already marked as mixed rebuilds instead of staying disabled.
			await conn.run("UPDATE t.rollup.meta SET version=3, has_mixed_attr=true");
			expect(await ensureSessionRollup(conn, "t", "t.main")).toMatchObject({ ready: true, hasMixedAttr: false });

			// A stored channel that differs from what the empty rows derive really is mixed.
			await conn.run("UPDATE t.main.events SET acquisition_channel='Paid Search' WHERE session_id='s7' AND received_at=1000");
			await conn.run("DROP SCHEMA t.rollup CASCADE");
			expect(await ensureSessionRollup(conn, "t", "t.main")).toMatchObject({ ready: true, hasMixedAttr: true });
		} finally {
			conn.closeSync();
			instance.closeSync();
		}
	});
});
