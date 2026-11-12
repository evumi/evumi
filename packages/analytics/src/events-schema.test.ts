import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { AnalyticsStore } from "./index";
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
