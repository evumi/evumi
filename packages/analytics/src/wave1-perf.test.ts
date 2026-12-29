import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DuckDBConnection } from "@duckdb/node-api";
import type { Receipt, ReportRequest } from "@evumi/shared";
import { AnalyticsStore } from "./index";
import { insertReceiptsWithCache } from "./ingest-batch";
import { applyMutations, validateMutations, type NativeMutation } from "./native-mutations";
import { classifyAcquisitionChannel } from "./report-sql";

const dirs: string[] = [];
const stores: AnalyticsStore[] = [];
afterEach(async () => {
	for (const s of stores.splice(0)) await s.close();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function openStore() {
	const dir = mkdtempSync(join(tmpdir(), "evumi-wave1-"));
	dirs.push(dir);
	const store = await AnalyticsStore.open(dir, { maxAttached: 4 });
	stores.push(store);
	return store;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const BASE = Date.UTC(2026, 5, 10, 12, 0, 0);

function makeReceipt(overrides: Partial<Receipt> = {}): Receipt {
	return {
		id: crypto.randomUUID(),
		sequence: "1",
		receivedAt: BASE,
		teamId: "team-1",
		siteId: "site-a",
		visitorId: "v1",
		previousVisitorId: "v1",
		name: "pageview",
		hostname: "example.com",
		pathname: "/",
		referrer: "",
		source: "",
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
		revenue: null,
		...overrides,
	};
}

describe("Wave 1 analytics optimizations", () => {
	test("classifyAcquisitionChannel matches SQL classification and persists on native ingest", async () => {
		const cases: Array<[string, string, string]> = [
			["cpc", "google.com", "Paid Search"],
			["PAID-SOCIAL", "facebook.com", "Paid Social"],
			["newsletter", "substack.com", "Email"],
			["display", "ads.example", "Display"],
			["", "www.Google.com", "Organic Search"],
			["", "x.com", "Organic Social"],
			["", "chat.openai.com", "AI Assistants"],
			["", "", "Direct"],
			["", "news.example.org", "Referral"],
		];
		for (const [medium, source, expected] of cases) {
			expect(classifyAcquisitionChannel(medium, source)).toBe(expected);
		}

		const store = await openStore();
		await store.ingest({
			id: "chan-batch",
			teamId: "team-1",
			events: cases.map(([utmMedium, source], idx) =>
				makeReceipt({
					visitorId: `v-${idx}`,
					previousVisitorId: `v-${idx}`,
					sequence: String(idx + 1),
					receivedAt: BASE + idx * 1000,
					utmMedium,
					source,
				}),
			),
		});
		const q: ReportRequest = {
			teamId: "team-1",
			siteId: "site-a",
			start: BASE - HOUR,
			end: BASE + HOUR,
			timezone: "UTC",
		};
		const breakdown = await store.breakdown(q, "channel", 20);
		expect(breakdown.rows.map((r) => r.name).sort()).toEqual(
			cases.map(([, , expected]) => expected).sort(),
		);
	});

	test("site- and range-scoped cache invalidation preserves historical and sibling-site totals across live ingest", async () => {
		const store = await openStore();
		const yesterday = BASE - 2 * DAY;
		await store.ingest({
			id: "seed-hist",
			teamId: "team-1",
			events: [
				makeReceipt({ siteId: "site-a", visitorId: "va-old", previousVisitorId: "va-old", receivedAt: yesterday, pathname: "/old" }),
				makeReceipt({ siteId: "site-b", visitorId: "vb-now", previousVisitorId: "vb-now", receivedAt: BASE, pathname: "/b" }),
				makeReceipt({ siteId: "site-a", visitorId: "va-now", previousVisitorId: "va-now", receivedAt: BASE, pathname: "/now" }),
			],
		});

		const qHistA: ReportRequest = { teamId: "team-1", siteId: "site-a", start: yesterday - HOUR, end: yesterday + HOUR, timezone: "UTC" };
		const qNowB: ReportRequest = { teamId: "team-1", siteId: "site-b", start: BASE - HOUR, end: BASE + HOUR, timezone: "UTC" };
		const qNowA: ReportRequest = { teamId: "team-1", siteId: "site-a", start: BASE - HOUR, end: BASE + HOUR, timezone: "UTC" };

		// Warm totalsCache for historical site-a, live site-b, and live site-a.
		expect((await store.breakdown(qHistA, "page")).totalVisitors).toBe(1);
		expect((await store.breakdown(qNowB, "page")).totalVisitors).toBe(1);
		expect((await store.breakdown(qNowA, "page")).totalVisitors).toBe(1);
		const hitsBefore = (await store.health()).sharedTotals;

		// Live ingest on site-a at BASE: should invalidate qNowA, but preserve qHistA and qNowB!
		await store.ingest({
			id: "live-a",
			teamId: "team-1",
			events: [
				makeReceipt({ siteId: "site-a", visitorId: "va-now-2", previousVisitorId: "va-now-2", receivedAt: BASE + 5000, pathname: "/now-2" }),
			],
		});

		expect((await store.breakdown(qHistA, "source")).totalVisitors).toBe(1);
		expect((await store.breakdown(qNowB, "source")).totalVisitors).toBe(1);
		const hitsAfter = (await store.health()).sharedTotals;
		// Both historical site-a and sibling site-b reused their cached denominators!
		expect(hitsAfter).toBe(hitsBefore + 2);

		// Meanwhile, live site-a was invalidated and reflects the new visitor immediately.
		expect((await store.breakdown(qNowA, "page")).totalVisitors).toBe(2);
	});

	test("details(sessions) pre-LIMIT pagination and sessionTimeline bounded scan return exact results", async () => {
		const store = await openStore();
		const events: Receipt[] = [];
		for (let i = 0; i < 12; i++) {
			events.push(
				makeReceipt({
					visitorId: `vis-${i}`,
					previousVisitorId: `vis-${i}`,
					sequence: String(i * 2 + 1),
					receivedAt: BASE + i * 60_000,
					pathname: `/p-${i}`,
					country: i % 2 === 0 ? "US" : "DE",
					browser: "Firefox",
				}),
			);
			events.push(
				makeReceipt({
					visitorId: `vis-${i}`,
					previousVisitorId: `vis-${i}`,
					sequence: String(i * 2 + 2),
					receivedAt: BASE + i * 60_000 + 5_000,
					pathname: `/p-${i}/next`,
					country: i % 2 === 0 ? "US" : "DE",
					browser: "Firefox",
				}),
			);
		}
		await store.ingest({ id: "sess-batch", teamId: "team-1", events });
		const q: ReportRequest = { teamId: "team-1", siteId: "site-a", start: BASE - HOUR, end: BASE + HOUR, timezone: "UTC" };
		const page1 = await store.details(q, { kind: "sessions", limit: 5, offset: 0, sort: "startedAt", direction: "desc" });
		expect(page1.total).toBe(12);
		expect(page1.hasMore).toBe(true);
		expect(page1.rows).toHaveLength(5);
		expect(page1.rows[0]).toMatchObject({ entryPage: "/p-11", exitPage: "/p-11/next", pageviews: 2, browser: "Firefox", country: "DE" });

		const timeline = await store.sessionTimeline(q, page1.rows[0]!.id);
		expect(timeline.map((e) => e.pathname)).toEqual(["/p-11", "/p-11/next"]);

		// An event attached long after the visit ended still belongs to its timeline.
		const conn = (store as unknown as { connection: DuckDBConnection }).connection;
		const db = await (store as unknown as { catalog(team: string): Promise<string> }).catalog("team-1");
		await conn.run(`UPDATE ${db}.events SET received_at=received_at+? WHERE session_id=? AND pathname='/p-11/next'`, [BigInt(5 * HOUR), page1.rows[0]!.id]);
		expect((await store.sessionTimeline(q, page1.rows[0]!.id)).map((e) => e.pathname)).toEqual(["/p-11", "/p-11/next"]);
	});

	test("bot batches keep cached human totals, and tied crawler rows have one order", async () => {
		const store = await openStore();
		const now = Date.now();
		await store.ingest({ id: "human", teamId: "team-1", events: [makeReceipt({ receivedAt: now - HOUR })] });
		const q: ReportRequest = { teamId: "team-1", siteId: "site-a", start: now - DAY, end: now + HOUR, timezone: "UTC" };
		const cache = (store as unknown as { totalsCache: Map<string, unknown> }).totalsCache;
		cache.set("probe", { team: "team-1", siteId: "site-a", start: q.start, end: q.end });
		const crawl = (operator: string, purpose: string) => ({
			id: crypto.randomUUID(), siteId: "site-a", teamId: "team-1", receivedAt: now - HOUR, name: "pageview", hostname: "example.com", pathname: "/",
			bot: "SameBot", category: "ai_crawler", crawl: { status: 200, bytes: 1, purpose, operator, verified: false },
		});
		const rows = [crawl("Zeta", "search"), crawl("Alpha", "training"), crawl("Alpha", "search")];
		await store.ingestBots({ id: "bots", teamId: "team-1", events: rows } as never);
		expect(cache.has("probe")).toBe(true);
		cache.delete("probe");
		expect((await store.crawls(q)).bots.map((b) => `${b.operator}/${b.purpose}`)).toEqual(["Alpha/search", "Alpha/training", "Zeta/search"]);
	});

	test("native-mutations attribution replay keeps receiver acquisition_channel identical to source after out-of-order earlier event", async () => {
		const source = await openStore();
		const receiver = await openStore();
		const srcRaw = source as unknown as { connection: DuckDBConnection; catalog(teamId: string): Promise<string> };
		const dstRaw = receiver as unknown as { connection: DuckDBConnection; catalog(teamId: string): Promise<string> };
		const srcDb = await srcRaw.catalog("team-1");
		const dstDb = await dstRaw.catalog("team-1");

		// First batch: later event arrives first with Referral source.
		const mutations1: NativeMutation[] = [];
		const r2 = makeReceipt({
			visitorId: "v-ooo",
			previousVisitorId: "v-ooo",
			receivedAt: BASE + 60_000,
			sequence: "2",
			pathname: "/second",
			source: "blog.example.org",
			utmMedium: "",
		});
		const res1 = await insertReceiptsWithCache(srcRaw.connection, srcDb, [r2], mutations1);
		res1.commitCache();
		await applyMutations(dstRaw.connection, dstDb, validateMutations(JSON.parse(JSON.stringify(mutations1))));

		// Second batch: earlier event arrives out of order with Paid Search attribution -> rewrites session attribution.
		const mutations2: NativeMutation[] = [];
		const r1 = makeReceipt({
			visitorId: "v-ooo",
			previousVisitorId: "v-ooo",
			receivedAt: BASE,
			sequence: "1",
			pathname: "/first",
			source: "google.com",
			utmMedium: "cpc",
		});
		const res2 = await insertReceiptsWithCache(srcRaw.connection, srcDb, [r1], mutations2);
		res2.commitCache();
		expect(mutations2.some((m) => m.kind === "attribution")).toBe(true);
		// Wire-protocol round-trip (JSON + validateMutations) must stay unchanged and update acquisition_channel on receiver.
		await applyMutations(dstRaw.connection, dstDb, validateMutations(JSON.parse(JSON.stringify(mutations2))));

		const srcRows = (await srcRaw.connection.runAndReadAll(`SELECT pathname, source, utm_medium, acquisition_channel FROM ${srcDb}.events ORDER BY received_at`)).getRowObjectsJson();
		const dstRows = (await dstRaw.connection.runAndReadAll(`SELECT pathname, source, utm_medium, acquisition_channel FROM ${dstDb}.events ORDER BY received_at`)).getRowObjectsJson();
		expect(srcRows).toEqual([
			{ pathname: "/first", source: "google.com", utm_medium: "cpc", acquisition_channel: "Paid Search" },
			{ pathname: "/second", source: "google.com", utm_medium: "cpc", acquisition_channel: "Paid Search" },
		]);
		expect(dstRows).toEqual(srcRows);

		const q: ReportRequest = { teamId: "team-1", siteId: "site-a", start: BASE - HOUR, end: BASE + HOUR, timezone: "UTC" };
		expect((await receiver.breakdown(q, "channel")).rows).toEqual((await source.breakdown(q, "channel")).rows);
		expect((await receiver.breakdown(q, "channel")).rows.map((r) => r.name)).toEqual(["Paid Search"]);
	});

	test("cold Parquet cross-UTC-midnight sessions retain entry/exit/bounce in statsQuery, statsV1, and details(sessions)", async () => {
		const store = await openStore();
		const day1 = Date.UTC(2026, 4, 1, 0, 0, 0);
		const day2 = Date.UTC(2026, 4, 2, 0, 0, 0);
		const day3 = Date.UTC(2026, 4, 3, 0, 0, 0);

		// Session starts on Day 1 at 23:50Z on /entry-day1 and continues on Day 2 at 00:10Z on /exit-day2.
		await store.ingest({
			id: "cross-midnight",
			teamId: "team-1",
			events: [
				makeReceipt({
					visitorId: "v-cross",
					previousVisitorId: "v-cross",
					receivedAt: day2 - 10 * 60_000,
					sequence: "1",
					pathname: "/entry-day1",
					source: "Google",
					country: "DE",
					browser: "Firefox",
				}),
				makeReceipt({
					visitorId: "v-cross",
					previousVisitorId: "v-cross",
					receivedAt: day2 + 10 * 60_000,
					sequence: "2",
					pathname: "/exit-day2",
					source: "Google",
					country: "DE",
					browser: "Firefox",
				}),
			],
		});

		// Archive Day 1 AND Day 2 into separate daily cold Parquet partitions (now = Day 5, hotRetentionDays = 1).
		const archived = await store.archiveColdDays("team-1", {
			hotRetentionDays: 1,
			now: day3 + 2 * DAY,
		});
		expect(archived.archivedDays.length).toBeGreaterThanOrEqual(2);

		// Query ONLY Day 2: time-pruned `eligible` reads Day 2 Parquet, while session_meta/ev_meta must still read Day 1 Parquet!
		const stats = await store.statsQuery(
			{ teamId: "team-1", siteId: "site-a", timezone: "UTC" },
			{
				site_id: "example.com",
				metrics: ["visitors", "bounce_rate"],
				dimensions: ["visit:entry_page", "visit:exit_page"],
				date_range: ["2026-05-02", "2026-05-02"],
			},
			[],
			day3 + 2 * DAY,
		);
		expect(stats.results).toEqual([
			{ dimensions: ["/entry-day1", "/exit-day2"], metrics: [1, 0] },
		]);

		const v1 = await store.statsV1(
			{ teamId: "team-1", siteId: "site-a", timezone: "UTC" },
			"breakdown",
			{
				site_id: "example.com",
				period: "custom",
				date: "2026-05-02,2026-05-02",
				property: "visit:entry_page",
				metrics: "visitors,bounce_rate",
			},
			[],
			day3 + 2 * DAY,
		);
		if (typeof v1 === "number") throw new Error("expected breakdown result");
		expect(v1.results).toEqual([
			{ entry_page: "/entry-day1", visitors: 1, bounce_rate: 0 },
		]);

		const day2Req: ReportRequest = { teamId: "team-1", siteId: "site-a", start: day2, end: day3, timezone: "UTC" };
		const sessDetails = await store.details(day2Req, { kind: "sessions", limit: 10, offset: 0 });
		expect(sessDetails.total).toBe(1);
		expect(sessDetails.rows[0]).toMatchObject({
			entryPage: "/entry-day1",
			exitPage: "/exit-day2",
			country: "DE",
			browser: "Firefox",
			bounceRate: 0,
		});
	});

	test("long-session extension, session merge, and late attribution invalidate earlier cached totals/breakdowns", async () => {
		const store = await openStore();
		const t0 = BASE; // 12:00

		// Build a long session starting at t0 (12:00) and continuing every 20m until t0 + 80m (13:20).
		await store.ingest({
			id: "long-1",
			teamId: "team-1",
			events: [
				makeReceipt({ visitorId: "v-long", previousVisitorId: "v-long", receivedAt: t0, sequence: "1", pathname: "/start", source: "Direct" }),
				makeReceipt({ visitorId: "v-long", previousVisitorId: "v-long", receivedAt: t0 + 20 * 60_000, sequence: "2", pathname: "/m20", source: "Direct" }),
				makeReceipt({ visitorId: "v-long", previousVisitorId: "v-long", receivedAt: t0 + 40 * 60_000, sequence: "3", pathname: "/m40", source: "Direct" }),
				makeReceipt({ visitorId: "v-long", previousVisitorId: "v-long", receivedAt: t0 + 60 * 60_000, sequence: "4", pathname: "/m60", source: "Direct" }),
				makeReceipt({ visitorId: "v-long", previousVisitorId: "v-long", receivedAt: t0 + 80 * 60_000, sequence: "5", pathname: "/m80", source: "Direct" }),
			],
		});

		// Warm totalsCache for the EARLY window [t0, t0 + 15m) — 80 minutes before the next event!
		const qEarly: ReportRequest = { teamId: "team-1", siteId: "site-a", start: t0, end: t0 + 15 * 60_000, timezone: "UTC" };
		const before = await store.overviewTotals(qEarly);
		expect(before.visitDuration).toBe(80 * 60);

		// Extend the same long session at t0 + 100m (outside t0 + 15m + 30m!) -> session duration becomes 100m.
		await store.ingest({
			id: "long-2",
			teamId: "team-1",
			events: [
				makeReceipt({ visitorId: "v-long", previousVisitorId: "v-long", receivedAt: t0 + 100 * 60_000, sequence: "6", pathname: "/m100", source: "Direct" }),
			],
		});

		// Earlier window's cached totals MUST have been invalidated and now reflect 100m duration!
		const afterExtend = await store.overviewTotals(qEarly);
		expect(afterExtend.visitDuration).toBe(100 * 60);

		// Also verify late out-of-order earlier event (rewriting attribution across the whole session) invalidates later cached window!
		const qLate: ReportRequest = { teamId: "team-1", siteId: "site-a", start: t0 + 90 * 60_000, end: t0 + 110 * 60_000, timezone: "UTC" };
		expect((await store.breakdown(qLate, "source")).rows[0]?.name).toBe("Direct");
		await store.ingest({
			id: "long-3-ooo",
			teamId: "team-1",
			events: [
				makeReceipt({ visitorId: "v-long", previousVisitorId: "v-long", receivedAt: t0 - 60_000, sequence: "0", pathname: "/true-entry", source: "Google" }),
			],
		});
		expect((await store.breakdown(qLate, "source")).rows[0]?.name).toBe("Google");
	});
});
