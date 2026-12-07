import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { AnalyticsStore } from "./index";
import { checkpointCatalog } from "./checkpoint";
import { receiptWindow } from "./ingest-batch";
import type { Receipt, ReportRequest } from "@evumi/shared";

const dirs: string[] = [], stores: AnalyticsStore[] = [];
afterEach(async () => {
	for (const s of stores.splice(0)) await s.close();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const t = Date.UTC(2026, 9, 14, 1);
const q: ReportRequest = { teamId: "schema-team", siteId: "schema-site", start: t - 1, end: t + 3_600_000, timezone: "UTC" };
const event = (overrides: Partial<Receipt> = {}): Receipt => ({
	id: crypto.randomUUID(), sequence: "1", receivedAt: t, teamId: q.teamId, siteId: q.siteId, visitorId: "visitor",
	previousVisitorId: "prev", name: "pageview", hostname: "example.com", pathname: "/", referrer: "", source: "", props: {},
	interactive: true, scrollDepth: null, engagementTime: 0, trackerVersion: 1, utmSource: "", utmMedium: "", utmCampaign: "",
	utmContent: "", utmTerm: "", browser: "Safari", os: "Mac", device: "Desktop", country: "", revenue: null, ...overrides,
});
async function open(dir: string) {
	const db = await AnalyticsStore.open(dir, { maxAttached: 1 });
	stores.push(db);
	return db;
}
async function close(db: AnalyticsStore) {
	await db.close();
	stores.splice(stores.indexOf(db), 1);
}
/** Runs SQL directly against the team database file, as an older release would have left it. */
async function onTeamFile(dir: string, run: (sql: (text: string) => Promise<Record<string, any>[]>) => Promise<void>) {
	const file = readdirSync(dir).find((f) => f.endsWith(".duckdb") && f !== "owner.duckdb");
	const instance = await DuckDBInstance.create(join(dir, file!)), c = await instance.connect();
	try { await run(async (text) => (await c.runAndReadAll(text)).getRowObjectsJson() as Record<string, any>[]); }
	finally { c.closeSync(); instance.closeSync(); }
}
const versions = (sql: (text: string) => Promise<Record<string, any>[]>) =>
	sql("SELECT string_agg(version::VARCHAR, ',' ORDER BY version) v FROM schema_migrations");
/** schema_migrations of a database created by this release. */
async function freshVersions() {
	const dir = mkdtempSync(join(tmpdir(), "evumi-events-schema-")); dirs.push(dir);
	const db = await open(dir);
	await db.ingest({ id: "fresh", teamId: q.teamId, events: [event()] });
	await close(db);
	let v = "";
	await onTeamFile(dir, async (sql) => { v = (await versions(sql))[0]!.v; });
	return v;
}
/** Recreate the previous layout: the same columns with id as a VARCHAR PRIMARY KEY. */
async function restoreKeyedLayout(dir: string, extra = "") {
	await onTeamFile(dir, async (sql) => {
		const columns = await sql("SELECT column_name,data_type,column_default,is_nullable FROM duckdb_columns() WHERE table_name='events' ORDER BY column_index");
		const ddl = columns.map((c) => `"${c.column_name}" ${c.data_type}${c.column_name === "id" ? " PRIMARY KEY" : ""}${c.column_default === null ? "" : ` DEFAULT ${c.column_default}`}${c.is_nullable || c.column_name === "id" ? "" : " NOT NULL"}`).join(",");
		await sql(`CREATE TABLE events_old (${ddl}); INSERT INTO events_old SELECT * FROM events; DROP TABLE events; ALTER TABLE events_old RENAME TO events; ${extra}`);
		expect((await primaryKeys(sql))[0]!.n).toBe(1);
	});
}
const primaryKeys = (sql: (text: string) => Promise<Record<string, any>[]>) =>
	sql("SELECT count(*)::INTEGER n FROM duckdb_constraints() WHERE table_name='events' AND constraint_type='PRIMARY KEY'");

test("new team databases store events without a primary key index", async () => {
	const dir = mkdtempSync(join(tmpdir(), "evumi-events-schema-")); dirs.push(dir);
	const db = await open(dir);
	expect((await db.ingest({ id: "one", teamId: q.teamId, events: [event()] })).written).toBe(1);
	await close(db);
	await onTeamFile(dir, async (sql) => expect((await primaryKeys(sql))[0]!.n).toBe(0));
});

test("an events table from an older release is rebuilt once with its rows, defaults and NOT NULL intact", async () => {
	const dir = mkdtempSync(join(tmpdir(), "evumi-events-schema-")); dirs.push(dir);
	let db = await open(dir);
	const kept = event({ pathname: "/kept", region: "CN-SH", city: "Shanghai", latitude: 31.2, longitude: 121.5 } as Partial<Receipt>);
	await db.ingest({ id: "before-upgrade", teamId: q.teamId, events: [kept, event({ sequence: "2", receivedAt: t + 1000, pathname: "/second" })] });
	await close(db);
	await restoreKeyedLayout(dir);
	let before: Record<string, any>[] = [];
	await onTeamFile(dir, async (sql) => { before = await sql("SELECT * EXCLUDE (props) FROM events ORDER BY sequence"); });

	db = await open(dir);
	// The first access is a read that its client abandons. The rebuild is queued as
	// background work, so the cancellation cannot interrupt or roll it back.
	const abandoned = new AbortController();
	const read = db.withSignal(abandoned.signal, () => db.overview(q));
	abandoned.abort();
	await read.catch(() => {});
	expect(await db.overview(q)).toMatchObject({ visitors: 1, pageviews: 2 });
	// The original receipt still deduplicates after the rebuild; a new one is written.
	expect((await db.ingest({ id: "after-upgrade", teamId: q.teamId, events: [kept, event({ sequence: "3", receivedAt: t + 2000 })] })).written).toBe(1);
	await close(db);

	const expected = await freshVersions();
	await onTeamFile(dir, async (sql) => {
		expect((await primaryKeys(sql))[0]!.n).toBe(0);
		expect((await sql("SELECT * EXCLUDE (props) FROM events WHERE sequence<3 ORDER BY sequence")).map((r) => JSON.stringify(r))).toEqual(before.map((r) => JSON.stringify(r)));
		const columns = await sql("SELECT column_name,column_default,is_nullable FROM duckdb_columns() WHERE table_name='events'");
		const column = (name: string) => columns.find((c) => c.column_name === name)!;
		expect(column("id").is_nullable).toBe(false);
		expect(column("received_at").is_nullable).toBe(false);
		expect(column("source_id").column_default).toContain("native");
		expect(column("order_quality").column_default).toContain("received");
		// Upgraded and newly created databases keep identical schema_migrations for native migration.
		expect((await versions(sql))[0]!.v).toBe(expected);
		expect((await sql("SELECT count(*)::INTEGER n FROM duckdb_tables() WHERE table_name='events_rebuild'"))[0]!.n).toBe(0);
	});
});

test("a tracker re-delivery up to its queue limit is deduplicated; repeats outside the receipt window are new receipts", async () => {
	const dir = mkdtempSync(join(tmpdir(), "evumi-events-schema-")); dirs.push(dir);
	const db = await open(dir);
	const original = event({ id: "a".repeat(64) });
	expect((await db.ingest({ id: "first", teamId: q.teamId, events: [original] })).written).toBe(1);
	// The same delivery id arrives in another batch, its queue time shifted by up to 300 s either way.
	for (const shift of [-300_000, 300_000, receiptWindow])
		expect((await db.ingest({ id: `redelivery${shift}`, teamId: q.teamId, events: [{ ...original, receivedAt: t + shift }] })).written).toBe(0);
	// Beyond the window the same id is treated as a new receipt.
	expect((await db.ingest({ id: "outside", teamId: q.teamId, events: [{ ...original, receivedAt: t + receiptWindow + 1 }] })).written).toBe(1);
	// Two copies inside one batch are written once.
	const twin = event({ id: "b".repeat(64), sequence: "2", receivedAt: t + 5000 });
	expect((await db.ingest({ id: "twins", teamId: q.teamId, events: [twin, { ...twin }] })).written).toBe(1);
	expect(await db.overview({ ...q, end: t + 2 * receiptWindow })).toMatchObject({ pageviews: 3 });
});

test("a failed rebuild keeps the keyed table in use instead of failing the team", async () => {
	const dir = mkdtempSync(join(tmpdir(), "evumi-events-schema-")); dirs.push(dir);
	let db = await open(dir);
	const kept = event();
	await db.ingest({ id: "before-upgrade", teamId: q.teamId, events: [kept] });
	await close(db);
	// A view occupying the rebuild table's name makes the rebuild fail.
	await restoreKeyedLayout(dir, "CREATE VIEW events_rebuild AS SELECT 1 x;");
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		db = await open(dir);
		expect((await db.ingest({ id: "after-upgrade", teamId: q.teamId, events: [kept, event({ sequence: "2", receivedAt: t + 1000 })] })).written).toBe(1);
		expect(await db.overview(q)).toMatchObject({ pageviews: 2 });
		await close(db);
		expect(warn.mock.calls.some(([line]) => String(line).startsWith("Events key rebuild failed"))).toBe(true);
	} finally { warn.mockRestore(); }
	await onTeamFile(dir, async (sql) => {
		expect((await primaryKeys(sql))[0]!.n).toBe(1);
		expect((await sql("SELECT count(*)::INTEGER n FROM events"))[0]!.n).toBe(2);
	});
});

const sessionPrimaryKeys = (sql: (text: string) => Promise<Record<string, any>[]>) =>
	sql("SELECT count(*)::INTEGER n FROM duckdb_constraints() WHERE table_name='sessions' AND constraint_type='PRIMARY KEY'");
const sessionIndexes = (sql: (text: string) => Promise<Record<string, any>[]>) =>
	sql("SELECT count(*)::INTEGER n FROM duckdb_indexes() WHERE table_name='sessions'");

/** Recreate the previous sessions layout: id VARCHAR PRIMARY KEY plus sessions_visitor ART index. */
async function restoreIndexedSessionsLayout(dir: string, extra = "") {
	await onTeamFile(dir, async (sql) => {
		const columns = await sql("SELECT column_name,data_type,column_default,is_nullable FROM duckdb_columns() WHERE table_name='sessions' ORDER BY column_index");
		const ddl = columns.map((c) => `"${c.column_name}" ${c.data_type}${c.column_name === "id" ? " PRIMARY KEY" : ""}${c.column_default === null ? "" : ` DEFAULT ${c.column_default}`}${c.is_nullable || c.column_name === "id" ? "" : " NOT NULL"}`).join(",");
		await sql(`CREATE TABLE sessions_old (${ddl}); INSERT INTO sessions_old SELECT * FROM sessions; DROP TABLE sessions; ALTER TABLE sessions_old RENAME TO sessions; CREATE INDEX sessions_visitor ON sessions(latest_visitor_id); ${extra}`);
		expect((await sessionPrimaryKeys(sql))[0]!.n).toBe(1);
		expect((await sessionIndexes(sql))[0]!.n).toBe(1);
	});
}

test("new team databases store sessions without primary key or secondary ART indexes", async () => {
	const dir = mkdtempSync(join(tmpdir(), "evumi-sessions-schema-")); dirs.push(dir);
	const db = await open(dir);
	expect((await db.ingest({ id: "s1", teamId: q.teamId, events: [event()] })).written).toBe(1);
	await close(db);
	await onTeamFile(dir, async (sql) => {
		expect((await sessionPrimaryKeys(sql))[0]!.n).toBe(0);
		expect((await sessionIndexes(sql))[0]!.n).toBe(0);
	});
});

test("an indexed sessions table from an older release is rebuilt once with rows, NOT NULL and schema_migrations intact", async () => {
	const dir = mkdtempSync(join(tmpdir(), "evumi-sessions-schema-")); dirs.push(dir);
	let db = await open(dir);
	await db.ingest({ id: "before-sessions-upgrade", teamId: q.teamId, events: [
		event({ pathname: "/start", source: "Google", country: "US" }),
		event({ sequence: "2", receivedAt: t + 1000, pathname: "/next" }),
	] });
	await close(db);
	await restoreIndexedSessionsLayout(dir);
	let before: Record<string, any>[] = [];
	await onTeamFile(dir, async (sql) => { before = await sql("SELECT * EXCLUDE (attribution) FROM sessions ORDER BY id"); });

	db = await open(dir);
	expect(await db.overview(q)).toMatchObject({ visitors: 1, visits: 1, pageviews: 2 });
	// Update the existing session after background rebuild completes (or while indexed).
	await db.ingest({ id: "after-sessions-upgrade", teamId: q.teamId, events: [
		event({ sequence: "3", receivedAt: t + 2000, pathname: "/end" }),
	] });
	expect(await db.overview(q)).toMatchObject({ visitors: 1, visits: 1, pageviews: 3 });
	expect((await db.breakdown(q, "exit_page")).rows[0]?.name).toBe("/end");
	await close(db);

	const expected = await freshVersions();
	await onTeamFile(dir, async (sql) => {
		expect((await sessionPrimaryKeys(sql))[0]!.n).toBe(0);
		expect((await sessionIndexes(sql))[0]!.n).toBe(0);
		const after = await sql("SELECT id,site_id,visitor_id,entry_page,exit_page,pageviews::INTEGER pageviews,events::INTEGER events FROM sessions");
		expect(after).toHaveLength(1);
		expect(after[0]).toMatchObject({ id: before[0]!.id, entry_page: "/start", exit_page: "/end", pageviews: 3, events: 3 });
		const columns = await sql("SELECT column_name,is_nullable FROM duckdb_columns() WHERE table_name='sessions'");
		expect(columns.find((c) => c.column_name === "id")!.is_nullable).toBe(false);
		expect(columns.find((c) => c.column_name === "attribution")).toBeDefined();
		expect((await versions(sql))[0]!.v).toBe(expected);
		expect((await sql("SELECT count(*)::INTEGER n FROM duckdb_tables() WHERE table_name='sessions_rebuild'"))[0]!.n).toBe(0);
	});
});

test("a failed sessions rebuild rolls back and keeps the indexed table usable", async () => {
	const dir = mkdtempSync(join(tmpdir(), "evumi-sessions-schema-")); dirs.push(dir);
	let db = await open(dir);
	await db.ingest({ id: "s-before", teamId: q.teamId, events: [event()] });
	await close(db);
	await restoreIndexedSessionsLayout(dir, "CREATE VIEW sessions_rebuild AS SELECT 1 x;");
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		db = await open(dir);
		await db.ingest({ id: "s-after", teamId: q.teamId, events: [event({ sequence: "2", receivedAt: t + 1000, pathname: "/two" })] });
		expect(await db.overview(q)).toMatchObject({ visits: 1, pageviews: 2 });
		await close(db);
		expect(warn.mock.calls.some(([line]) => String(line).startsWith("Sessions index rebuild failed"))).toBe(true);
	} finally { warn.mockRestore(); }
	await onTeamFile(dir, async (sql) => {
		expect((await sessionPrimaryKeys(sql))[0]!.n).toBe(1);
		expect((await sessionIndexes(sql))[0]!.n).toBe(1);
		expect((await sql("SELECT count(*)::INTEGER n FROM sessions"))[0]!.n).toBe(1);
	});
});

test("repeated session updates, out-of-order arrivals and session merges produce zero duplicate session rows", async () => {
	const dir = mkdtempSync(join(tmpdir(), "evumi-sessions-dedup-")); dirs.push(dir);
	const db = await open(dir);
	// Repeated updates across 5 batches to the same session.
	for (let i = 0; i < 5; i++) {
		await db.ingest({ id: `u-${i}`, teamId: q.teamId, events: [event({ sequence: String(i + 1), receivedAt: t + i * 10_000, pathname: `/p${i}`, source: "First" })] });
	}
	// Separate later session that will be bridged and merged.
	await db.ingest({ id: "later-session", teamId: q.teamId, events: [event({ sequence: "6", receivedAt: t + 35 * 60_000, pathname: "/late", source: "Second" })] });
	// Bridge merges both sessions; then an earlier event rewrites start & attribution; then a middle event repairs exit only.
	await db.ingest({ id: "bridge", teamId: q.teamId, events: [event({ sequence: "7", receivedAt: t + 20 * 60_000, pathname: "/bridge" })] });
	await db.ingest({ id: "earlier", teamId: q.teamId, events: [event({ sequence: "8", receivedAt: t - 5_000, pathname: "/real-entry", source: "Earliest" })] });
	await db.ingest({ id: "middle", teamId: q.teamId, events: [event({ sequence: "9", receivedAt: t + 15 * 60_000, pathname: "/middle", source: "Ignored" })] });
	await db.ingest({ id: "late-eng", teamId: q.teamId, events: [event({ sequence: "10", receivedAt: t + 12 * 60_000, name: "engagement", engagementTime: 3000, interactive: false })] });
	const wide = { ...q, start: t - 60_000, end: t + 60 * 60_000 };
	expect(await db.overview(wide)).toMatchObject({ visits: 1, visitors: 1, pageviews: 9 });
	expect((await db.breakdown(wide, "entry_page")).rows[0]?.name).toBe("/real-entry");
	expect((await db.breakdown(wide, "exit_page")).rows[0]?.name).toBe("/late");
	expect((await db.breakdown(wide, "source")).rows).toMatchObject([{ name: "Earliest", pageviews: 9 }]);
	await close(db);
	await onTeamFile(dir, async (sql) => {
		const counts = (await sql("SELECT count(*)::INTEGER total, count(DISTINCT id)::INTEGER distinct_ids FROM sessions"))[0]!;
		expect(counts).toEqual({ total: 1, distinct_ids: 1 });
	});
});

test("out-of-order non-earlier pageviews skip attribution UPDATE while earlier arrivals and merges bound event scans", async () => {
	const dir = mkdtempSync(join(tmpdir(), "evumi-bounded-repair-")); dirs.push(dir);
	const db = await open(dir);
	await db.ingest({ id: "b1", teamId: q.teamId, events: [
		event({ sequence: "1", receivedAt: t + 60_000, pathname: "/entry", source: "Original", country: "US" }),
		event({ sequence: "2", receivedAt: t + 180_000, pathname: "/exit" }),
	] });
	const conn = (db as any).connection;
	const executed: string[] = [];
	const origRun = conn.run.bind(conn), origRead = conn.runAndReadAll.bind(conn);
	conn.run = (sql: string, ...args: any[]) => { executed.push(sql); return origRun(sql, ...args); };
	conn.runAndReadAll = (sql: string, ...args: any[]) => { executed.push(sql); return origRead(sql, ...args); };
	try {
		// Middle out-of-order pageview: repairs pages with bounded received_at, skips attribution UPDATE & first query.
		await db.ingest({ id: "b2", teamId: q.teamId, events: [event({ sequence: "3", receivedAt: t + 120_000, pathname: "/middle", source: "Late", country: "DE" })] });
		expect(executed.some((s) => s.includes("UPDATE") && s.includes("SET source=?"))).toBe(false);
		expect(executed.some((s) => s.includes("first(pathname") && s.includes("received_at>=?") && s.includes("received_at<=?"))).toBe(true);
		executed.length = 0;
		// Out-of-order engagement ping: runs zero repair queries on events.
		await db.ingest({ id: "b3", teamId: q.teamId, events: [event({ sequence: "4", receivedAt: t + 90_000, name: "engagement", engagementTime: 4000, interactive: false })] });
		expect(executed.some((s) => s.includes("first(pathname"))).toBe(false);
		expect(executed.some((s) => s.includes("UPDATE") && s.includes("SET source=?"))).toBe(false);
		executed.length = 0;
		// Earlier pageview: runs bounded attribution UPDATE + first + pages.
		await db.ingest({ id: "b4", teamId: q.teamId, events: [event({ sequence: "5", receivedAt: t, pathname: "/earliest", source: "Earliest", country: "JP" })] });
		const attrUpdate = executed.find((s) => s.includes("UPDATE") && s.includes("SET source=?"));
		expect(attrUpdate).toBeDefined();
		expect(attrUpdate).toContain("received_at>=?");
		expect(attrUpdate).toContain("received_at<=?");
		executed.length = 0;
		// Session merge: UPDATE events SET session_id=? must be bounded by received_at.
		await db.ingest({ id: "b5", teamId: q.teamId, events: [event({ sequence: "6", receivedAt: t + 35 * 60_000, pathname: "/later" })] });
		executed.length = 0;
		await db.ingest({ id: "b6", teamId: q.teamId, events: [event({ sequence: "7", receivedAt: t + 20 * 60_000, pathname: "/bridge" })] });
		const mergeUpdate = executed.find((s) => s.includes("UPDATE") && s.includes("SET session_id=?"));
		expect(mergeUpdate).toBeDefined();
		expect(mergeUpdate).toContain("received_at>=?");
		expect(mergeUpdate).toContain("received_at<=?");
	} finally {
		conn.run = origRun;
		conn.runAndReadAll = origRead;
	}
	const wide = { ...q, end: t + 60 * 60_000 };
	expect((await db.breakdown(wide, "entry_page")).rows[0]?.name).toBe("/earliest");
	expect((await db.breakdown(wide, "exit_page")).rows[0]?.name).toBe("/later");
	expect((await db.breakdown(wide, "country")).rows).toMatchObject([{ name: "JP", pageviews: 6 }]);
});

test("expired ingest_batches older than 30 days are pruned in background while recent batches remain deduplicated", async () => {
	const dir = mkdtempSync(join(tmpdir(), "evumi-batch-prune-")); dirs.push(dir);
	let db = await open(dir);
	await db.ingest({ id: "recent-batch", teamId: q.teamId, events: [event()] });
	await close(db);
	const oldAt = Date.now() - 35 * 86_400_000;
	await onTeamFile(dir, async (sql) => {
		await sql(`INSERT INTO ingest_batches VALUES ('expired-batch', ${oldAt}, 5)`);
		expect((await sql("SELECT count(*)::INTEGER n FROM ingest_batches"))[0]!.n).toBe(2);
	});
	db = await open(dir);
	expect(await db.overview(q)).toMatchObject({ pageviews: 1 });
	// Replaying the recent batch still deduplicates; closing drains background prune.
	expect(await db.ingest({ id: "recent-batch", teamId: q.teamId, events: [event({ sequence: "2" })] })).toMatchObject({ duplicate: true, written: 0 });
	await close(db);
	await onTeamFile(dir, async (sql) => {
		const ids = (await sql("SELECT id FROM ingest_batches ORDER BY id")).map((r) => r.id);
		expect(ids).toEqual(["recent-batch"]);
	});
});

test("checkpointCatalog skips :memory: catalogs and warns without throwing on post-commit CHECKPOINT errors", async () => {
	const instance = await DuckDBInstance.create(":memory:");
	const conn = await instance.connect();
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		// :memory: catalog is skipped cleanly without calling CHECKPOINT or warning.
		await expect(checkpointCatalog(conn, "memory")).resolves.toBeUndefined();
		expect(warn).not.toHaveBeenCalled();

		// Simulated CHECKPOINT error on a persistent catalog logs a warning and resolves (never 500).
		const fakeConn = {
			runAndReadAll: async () => ({ getRowObjectsJson: () => [{ path: "/tmp/fake.duckdb" }] }),
			run: async () => { throw new Error("Simulated post-commit checkpoint interrupt"); },
		} as unknown as import("@duckdb/node-api").DuckDBConnection;
		await expect(checkpointCatalog(fakeConn, "t_fake")).resolves.toBeUndefined();
		expect(warn.mock.calls.some(([line]) => String(line).includes("Post-commit CHECKPOINT failed"))).toBe(true);
	} finally {
		warn.mockRestore();
		conn.closeSync();
		instance.closeSync();
	}
});

test("ingest succeeds even if post-commit expired-batch probe throws", async () => {
	const dir = mkdtempSync(join(tmpdir(), "evumi-post-commit-prune-")); dirs.push(dir);
	const db = await open(dir);
	await db.ingest({ id: "seed-1", teamId: q.teamId, events: [event()] });
	// Force next ingest to re-run hasExpiredIngestBatches and inject a failure on that probe only.
	(db as any).batchPruneCheckedAt.clear();
	const conn = (db as any).connection;
	const origRead = conn.runAndReadAll.bind(conn);
	let injected = false;
	conn.runAndReadAll = (sql: string, ...args: any[]) => {
		if (!injected && sql.includes("ingest_batches WHERE committed_at<?")) {
			injected = true;
			return Promise.reject(new Error("Simulated transient post-commit probe error"));
		}
		return origRead(sql, ...args);
	};
	try {
		const res = await db.ingest({ id: "seed-2", teamId: q.teamId, events: [event({ sequence: "2", receivedAt: t + 1000 })] });
		expect(res).toEqual({ duplicate: false, written: 1 });
		expect(injected).toBe(true);
	} finally {
		conn.runAndReadAll = origRead;
	}
	expect(await db.overview(q)).toMatchObject({ pageviews: 2 });
});

test("queueKeyRebuild and queueSessionsRebuild retry after transient 503 busy rejection", async () => {
	const dir = mkdtempSync(join(tmpdir(), "evumi-rebuild-retry-")); dirs.push(dir);
	let db = await open(dir);
	await db.ingest({ id: "pre-busy", teamId: q.teamId, events: [event()] });
	await close(db);
	await restoreKeyedLayout(dir);
	await restoreIndexedSessionsLayout(dir);

	const warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		db = await open(dir);
		// Simulate queue saturation (pending = 64) during the first attach so background rebuilds reject with 503.
		const internal = db as unknown as {
			pending: number;
			keyRebuilds: Set<string>;
			sessionRebuilds: Set<string>;
			pendingKeyRebuilds: Set<string>;
			pendingSessionRebuilds: Set<string>;
			catalog(teamId: string): Promise<string>;
		};
		const savedPending = internal.pending;
		internal.pending = 64;
		const alias = await internal.catalog(q.teamId);
		// Let rejected microtasks settle.
		await Promise.resolve();
		await Promise.resolve();
		internal.pending = savedPending;

		// Both rebuilds must have cleared from keyRebuilds/sessionRebuilds and marked pending retry!
		expect(internal.keyRebuilds.has(alias)).toBe(false);
		expect(internal.sessionRebuilds.has(alias)).toBe(false);
		expect(internal.pendingKeyRebuilds.has(alias)).toBe(true);
		expect(internal.pendingSessionRebuilds.has(alias)).toBe(true);

		// Next normal operation retries and completes BOTH rebuilds!
		expect(await db.overview(q)).toMatchObject({ pageviews: 1 });
		// Drain the background lane before close() sets closed=true.
		await (db as unknown as { serial<T>(fn: () => Promise<T>, kind: string): Promise<T> }).serial(async () => {}, "background");
		await close(db);
	} finally {
		warn.mockRestore();
	}

	await onTeamFile(dir, async (sql) => {
		expect((await primaryKeys(sql))[0]!.n).toBe(0);
		expect((await sessionPrimaryKeys(sql))[0]!.n).toBe(0);
		expect((await sessionIndexes(sql))[0]!.n).toBe(0);
	});
});
