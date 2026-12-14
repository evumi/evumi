import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsStore } from "./index";
import type { Receipt, ReportRequest } from "@evumi/shared";
const dirs: string[] = [];
const stores: AnalyticsStore[] = [];
afterEach(async () => {
	for (const s of stores.splice(0)) await s.close();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
async function store() {
	const dir = mkdtempSync(join(tmpdir(), "evumi-scheduler-"));
	dirs.push(dir);
	const db = await AnalyticsStore.open(dir, { maxAttached: 2 });
	stores.push(db);
	return db;
}
type Lane = "light" | "priority" | "read" | "write" | "background";
// The gate is private; tests drive it directly to control ordering deterministically.
const gate = (db: AnalyticsStore) => db as unknown as {
	serial<T>(op: () => Promise<T>, kind?: Lane): Promise<T>;
	aging: { read: number; write: number; background: number };
};
const t = Date.UTC(2026, 9, 14, 1);
const q: ReportRequest = { teamId: "team-a", siteId: "site-a", start: t - 1, end: t + 3600000, timezone: "UTC" };
const event = (overrides: Partial<Receipt> = {}): Receipt => ({
	id: crypto.randomUUID(), sequence: "1", receivedAt: t, teamId: q.teamId, siteId: q.siteId,
	visitorId: "visitor", previousVisitorId: "prev", name: "pageview", hostname: "example.com",
	pathname: "/", referrer: "", source: "", props: {}, interactive: true, scrollDepth: null,
	engagementTime: 0, trackerVersion: 1, utmSource: "", utmMedium: "", utmCampaign: "", utmContent: "",
	utmTerm: "", browser: "Safari", os: "Mac", device: "Desktop", country: "", revenue: null, ...overrides,
});
const visits = (n: number, overrides: Partial<Receipt> = {}) => Array.from({ length: n }, (_, i) =>
	event({ visitorId: `v-${overrides.siteId ?? q.siteId}-${overrides.pathname ?? "/"}-${i}`, previousVisitorId: `p-${i}`, sequence: String(i + 1), receivedAt: t + i * 1000, ...overrides }));
function blocker(db: AnalyticsStore) {
	let release!: () => void;
	const held = new Promise<void>(resolve => (release = resolve));
	const done = gate(db).serial(() => held, "write");
	return { release, done };
}

test("queued work runs light, then priority, then reports, then writes, then background", async () => {
	const db = await store();
	const order: string[] = [];
	const hold = blocker(db);
	const jobs = (["background", "write", "read", "priority", "light"] as Lane[]).map(kind =>
		gate(db).serial(async () => { order.push(kind); }, kind));
	hold.release();
	await Promise.all([hold.done, ...jobs]);
	expect(order).toEqual(["light", "priority", "read", "write", "background"]);
});

test("an aged breakdown read runs before newer priority overview reads so breakdowns cannot starve", async () => {
	const db = await store();
	gate(db).aging.read = 10;
	const order: string[] = [];
	const hold = blocker(db);
	// Queue read first, wait past aging.read, then queue a newer priority read.
	const readJob = gate(db).serial(async () => { order.push("read"); }, "read");
	await new Promise((r) => setTimeout(r, 20));
	const prioJob = gate(db).serial(async () => { order.push("priority"); }, "priority");
	hold.release();
	await Promise.all([hold.done, readJob, prioJob]);
	expect(order).toEqual(["read", "priority"]);
});

test("older or concurrent priority jobs stay ahead of reads even after a long blocker and never starve writes", async () => {
	const db = await store();
	gate(db).aging.read = 10;
	const order: string[] = [];
	const hold = blocker(db);
	const prioJob = gate(db).serial(async () => { order.push("priority"); }, "priority");
	const readJob = gate(db).serial(async () => { order.push("read"); }, "read");
	// Hold blocker longer than aging.read; concurrent priority must NOT invert behind read.
	await new Promise((r) => setTimeout(r, 25));
	hold.release();
	await Promise.all([hold.done, prioJob, readJob]);
	expect(order).toEqual(["priority", "read"]);

	// Aged write still beats priority so ingestion cannot starve.
	gate(db).aging.write = 0;
	const writeOrder: string[] = [];
	const hold2 = blocker(db);
	const p2 = gate(db).serial(async () => { writeOrder.push("priority"); }, "priority");
	const w2 = gate(db).serial(async () => { writeOrder.push("write"); }, "write");
	hold2.release();
	await Promise.all([hold2.done, p2, w2]);
	expect(writeOrder).toEqual(["write", "priority"]);
});

test("priority overviewCard jumps ahead of queued breakdowns, warms sharedTotals, and honors queued/running aborts", async () => {
	const db = await store();
	await db.ingest({ id: "seed-prio", teamId: q.teamId, events: visits(4, { pathname: "/home" }) });
	const beforeHits = (await db.health()).sharedTotals;
	const hold = blocker(db);
	const completed: string[] = [];
	// Queue breakdowns FIRST and overviewCard/overviewTotals LAST; priority jobs must still run first.
	const pageP = db.breakdown(q, "page").then(r => { completed.push("page"); return r; });
	const sourceP = db.breakdown(q, "source").then(r => { completed.push("source"); return r; });
	const overviewP = db.overviewCard(q).then(r => { completed.push("overview"); return r; });
	const totalsP = db.overviewTotals(q).then(r => { completed.push("totals"); return r; });
	// Queued priority abort -> 499
	const queuedCtrl = new AbortController();
	const abortedP = db.withSignal(queuedCtrl.signal, () => db.overviewTotals(q));
	queuedCtrl.abort();
	await expect(abortedP).rejects.toMatchObject({ status: 499 });
	hold.release();
	const [page, source, overview, totals] = await Promise.all([pageP, sourceP, overviewP, totalsP, hold.done]);
	expect(completed.slice(0, 2)).toEqual(["overview", "totals"]);
	expect(overview.visitors).toBe(4);
	expect(totals.visitors).toBe(4);
	expect(page.totalVisitors).toBe(4);
	expect(source.totalVisitors).toBe(4);
	// Both breakdowns (and overviewTotals) hit totalsCache warmed by overviewCard.
	expect((await db.health()).sharedTotals).toBeGreaterThanOrEqual(beforeHits + 3);

	// Running priority abort interrupts cleanly without poisoning connection or totalsCache.
	const runCtrl = new AbortController();
	const slowPrio = db.withSignal(runCtrl.signal, () => gate(db).serial(async () => {
		const conn = (db as unknown as { connection: { run(sql: string): Promise<unknown> } }).connection;
		const running = conn.run("SELECT count(*) FROM range(10000000000) a");
		setTimeout(() => runCtrl.abort(), 20);
		return running;
	}, "priority"));
	await expect(slowPrio).rejects.toMatchObject({ status: 499 });
	expect((await db.health()).interrupted).toBe(1);
	expect((await db.overviewCard(q)).visitors).toBe(4);
});

test("an aged write runs before newer reports so ingestion cannot starve", async () => {
	const db = await store();
	gate(db).aging.write = 0;
	const order: string[] = [];
	const hold = blocker(db);
	const jobs = [gate(db).serial(async () => { order.push("read"); }, "read"), gate(db).serial(async () => { order.push("write"); }, "write")];
	hold.release();
	await Promise.all([hold.done, ...jobs]);
	expect(order).toEqual(["write", "read"]);
});

test("an aborted request leaves the queue without running and does not block later work", async () => {
	const db = await store();
	const hold = blocker(db);
	const controller = new AbortController();
	let ran = false;
	const queued = db.withSignal(controller.signal, () => gate(db).serial(async () => { ran = true; }, "read"));
	const after = gate(db).serial(async () => "after", "read");
	controller.abort();
	await expect(queued).rejects.toMatchObject({ status: 499 });
	hold.release();
	expect(await after).toBe("after");
	expect(ran).toBe(false);
	expect((await db.health()).cancelled).toBe(1);
	// Writes never take a request signal, so a disconnecting client cannot drop ingestion.
	const write = new AbortController();
	write.abort();
	expect(await db.withSignal(write.signal, () => gate(db).serial(async () => "written", "write"))).toBe("written");
});

test("an already aborted request is rejected before it queues", async () => {
	const db = await store();
	const controller = new AbortController();
	controller.abort();
	await expect(db.withSignal(controller.signal, () => db.overview(q))).rejects.toMatchObject({ status: 499 });
	expect((await db.health()).cancelled).toBe(1);
});

test("an abort while a report runs interrupts it and the connection stays usable", async () => {
	const db = await store();
	await db.ingest({ id: "seed", teamId: q.teamId, events: visits(20) });
	const controller = new AbortController();
	const slow = db.withSignal(controller.signal, () => gate(db).serial(async () => {
		const conn = (db as unknown as { connection: { run(sql: string): Promise<unknown> } }).connection;
		const running = conn.run("SELECT count(*) FROM range(10000000000) a");
		setTimeout(() => controller.abort(), 20);
		return running;
	}, "read"));
	await expect(slow).rejects.toMatchObject({ status: 499 });
	expect((await db.health()).interrupted).toBe(1);
	expect(await db.overview(q)).toMatchObject({ visitors: 20 });
});

test("shared denominators are reused within one committed state and refreshed after ingestion", async () => {
	const db = await store();
	await db.ingest({ id: "a", teamId: q.teamId, events: visits(3, { pathname: "/a" }) });
	const first = await db.breakdown(q, "page");
	const before = (await db.health()).sharedTotals;
	expect((await db.breakdown(q, "source")).rows.length).toBeGreaterThan(0);
	expect((await db.health()).sharedTotals).toBe(before + 1);
	await db.ingest({ id: "b", teamId: q.teamId, events: visits(1, { pathname: "/b" }) });
	const second = await db.breakdown(q, "page");
	expect(second).not.toEqual(first);
	const a = second.rows.find(row => row.name === "/a")!, b = second.rows.find(row => row.name === "/b")!;
	expect(a.visitors).toBe(3);
	expect(b.visitors).toBe(1);
	// The percentage denominator is the post-ingest total, not the cached pre-ingest one.
	expect(JSON.stringify(second)).toBe(JSON.stringify(await db.breakdown({ ...q, end: q.end - 1 }, "page")));
});

test("shared denominators never cross sites or teams", async () => {
	const db = await store();
	await db.ingest({ id: "a", teamId: "team-a", events: visits(4) });
	await db.ingest({ id: "b", teamId: "team-a", events: visits(2, { siteId: "site-b" }) });
	await db.ingest({ id: "c", teamId: "team-c", events: visits(1, { teamId: "team-c" }) });
	const a = await db.overviewTotals(q);
	const b = await db.overviewTotals({ ...q, siteId: "site-b" });
	const c = await db.overviewTotals({ ...q, teamId: "team-c" });
	expect([a, b, c].map(r => (r as { visitors: number }).visitors)).toEqual([4, 2, 1]);
	const pages = await Promise.all([db.breakdown(q, "page"), db.breakdown({ ...q, siteId: "site-b" }, "page"), db.breakdown({ ...q, teamId: "team-c" }, "page")]);
	expect(pages.map(p => p.rows[0]?.visitors)).toEqual([4, 2, 1]);
});

test("close waits for queued work before releasing the database", async () => {
	const db = await store();
	stores.splice(stores.indexOf(db), 1);
	const hold = blocker(db);
	const queued = gate(db).serial(async () => "finished", "read");
	const closing = db.close();
	await expect(gate(db).serial(async () => "late", "read")).rejects.toMatchObject({ status: 503 });
	hold.release();
	expect(await queued).toBe("finished");
	await closing;
});

test("writes to another team do not invalidate cached sharedTotals for an untouched team", async () => {
	const db = await store();
	await db.ingest({ id: "team-a-1", teamId: "team-a", events: visits(3, { pathname: "/a" }) });
	await db.ingest({ id: "team-b-1", teamId: "team-b", events: visits(2, { teamId: "team-b", siteId: "site-b", pathname: "/b" }) });
	expect((await db.breakdown(q, "page")).rows[0]?.visitors).toBe(3);
	const before = (await db.health()).sharedTotals;
	// Writing to team-b must NOT evict team-a's cached totals.
	await db.ingest({ id: "team-b-2", teamId: "team-b", events: visits(1, { teamId: "team-b", siteId: "site-b", pathname: "/b2", visitorId: "v-b-new" }) });
	expect((await db.breakdown(q, "source")).rows.length).toBeGreaterThan(0);
	expect((await db.health()).sharedTotals).toBe(before + 1);
	// Writing to team-a DOES invalidate team-a's cache so fresh data is returned.
	await db.ingest({ id: "team-a-2", teamId: "team-a", events: visits(1, { pathname: "/a2", visitorId: "v-a-new" }) });
	expect((await db.breakdown(q, "page")).totalVisitors).toBe(4);
});

test("funnel and explore JS computation runs outside the DuckDB serial lock", async () => {
	const db = await store();
	await db.ingest({ id: "j1", teamId: q.teamId, events: [
		event({ sequence: "1", receivedAt: t, name: "pageview", pathname: "/step1" }),
		event({ sequence: "2", receivedAt: t + 1000, name: "pageview", pathname: "/step2" }),
	] });
	const raw = db as unknown as { running?: unknown; mapJourneys: (rows: any[]) => any[] };
	const origMap = raw.mapJourneys.bind(db);
	const runningDuringMap: boolean[] = [];
	raw.mapJourneys = (rows: any[]) => {
		runningDuringMap.push(raw.running !== undefined);
		return origMap(rows);
	};
	try {
		const funnel = await db.funnel(q, {
			mode: "sequential",
			counting: "sessions",
			windowMinutes: 0,
			steps: [
				{ name: "S1", kind: "page", value: "/step1", match: "exact" },
				{ name: "S2", kind: "page", value: "/step2", match: "exact" },
			],
		});
		expect(funnel.steps.map(s => s.count)).toEqual([1, 1]);
		const explore = await db.explore(q, { direction: "forward", path: [{ kind: "page", value: "/step1" }] });
		expect(explore.rows).toEqual([{ kind: "page", value: "/step2", count: 1 }]);
		expect(runningDuringMap).toEqual([false, false]);
	} finally {
		raw.mapJourneys = origMap;
	}
});
