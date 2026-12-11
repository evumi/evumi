import { afterEach, describe, expect, test } from "bun:test";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { readCsv, schemas } from "@evumi/imports";
import type { Receipt } from "@evumi/shared";
import { createBotTable, insertBots } from "./bots";
import { createCeTables } from "./ce-storage";
import { createImportTables } from "./import-storage";
import { insertReceipts } from "./ingest-batch";
import {
  csvCell,
  deleteSiteAnalytics,
  exportFullBreakdownCsv,
  exportPlausibleCsvTables,
  exportRawEvents,
  pruneSiteRetention,
} from "./site-lifecycle";

type Harness = {
  dir: string;
  instance: DuckDBInstance;
  connection: DuckDBConnection;
  db: string;
};

const harnesses: Harness[] = [];

async function createTeamDuckDB(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "evumi-lifecycle-duckdb-"));
  const instance = await DuckDBInstance.create(join(dir, "owner.duckdb"), {
    memory_limit: "256MB",
    threads: "1",
  });
  const connection = await instance.connect();
  const db = "t_team_lifecycle";
  const dbFile = join(dir, `${db}.duckdb`).replaceAll("'", "''");
  await connection.run(`ATTACH '${dbFile}' AS ${db}`);
  await connection.run(`
    CREATE TABLE ${db}.schema_migrations (version INTEGER PRIMARY KEY);
    CREATE TABLE ${db}.ingest_batches (id VARCHAR PRIMARY KEY, committed_at BIGINT NOT NULL, event_count INTEGER NOT NULL);
    CREATE TABLE ${db}.events (
      id VARCHAR NOT NULL, site_id VARCHAR NOT NULL, received_at BIGINT NOT NULL, sequence BIGINT NOT NULL,
      visitor_id VARCHAR NOT NULL, session_id VARCHAR NOT NULL, name VARCHAR NOT NULL,
      hostname VARCHAR NOT NULL, pathname VARCHAR NOT NULL, props JSON NOT NULL, interactive BOOLEAN NOT NULL,
      referrer VARCHAR NOT NULL, source VARCHAR NOT NULL, utm_source VARCHAR NOT NULL, utm_medium VARCHAR NOT NULL,
      utm_campaign VARCHAR NOT NULL, utm_content VARCHAR NOT NULL, utm_term VARCHAR NOT NULL,
      browser VARCHAR NOT NULL, os VARCHAR NOT NULL, device VARCHAR NOT NULL, country VARCHAR NOT NULL,
      scroll_depth INTEGER, engagement_time BIGINT NOT NULL, revenue_amount DECIMAL(18,3), revenue_currency VARCHAR,
      order_quality VARCHAR NOT NULL DEFAULT 'received', source_id VARCHAR NOT NULL DEFAULT 'native', import_id VARCHAR,
      region VARCHAR DEFAULT '', city VARCHAR DEFAULT '', latitude DOUBLE, longitude DOUBLE, region_code VARCHAR DEFAULT ''
    );
    CREATE TABLE ${db}.sessions (
      id VARCHAR NOT NULL, site_id VARCHAR NOT NULL, visitor_id VARCHAR NOT NULL, latest_visitor_id VARCHAR NOT NULL,
      started_at BIGINT NOT NULL, last_at BIGINT NOT NULL, last_behavior_at BIGINT NOT NULL,
      pageviews BIGINT NOT NULL, events BIGINT NOT NULL, is_bounce BOOLEAN NOT NULL,
      entry_page VARCHAR NOT NULL, exit_page VARCHAR NOT NULL, source VARCHAR NOT NULL, attribution JSON
    );
  `);
  await createImportTables(connection, db);
  await createCeTables(connection, db);
  await createBotTable(connection, db);

  const harness = { dir, instance, connection, db };
  harnesses.push(harness);
  return harness;
}

function receipt(overrides: Partial<Receipt> & { id: string; siteId: string; receivedAt: number; visitorId: string }): Receipt {
  return {
    teamId: "team-1",
    sequence: "1",
    previousVisitorId: overrides.visitorId,
    name: "pageview",
    hostname: "example.com",
    pathname: "/",
    referrer: "",
    source: "Google",
    props: {},
    interactive: true,
    scrollDepth: null,
    engagementTime: 0,
    trackerVersion: 3,
    utmSource: "",
    utmMedium: "",
    utmCampaign: "",
    utmContent: "",
    utmTerm: "",
    revenue: null,
    browser: "Chrome",
    browserVersion: "124",
    os: "macOS",
    osVersion: "14.5",
    device: "Desktop",
    country: "US",
    region: "California",
    regionCode: "US-CA",
    city: "San Francisco",
    cityGeonameId: 5391959,
    ...overrides,
  };
}

async function countTable(c: DuckDBConnection, sql: string): Promise<number> {
  const rows = (await c.runAndReadAll(sql)).getRowObjectsJson() as Array<{ n: string }>;
  return Number(rows[0]!.n);
}

afterEach(() => {
  while (harnesses.length) {
    const h = harnesses.pop()!;
    try {
      h.connection.closeSync();
    } catch {}
    try {
      h.instance.closeSync();
    } catch {}
    rmSync(h.dir, { recursive: true, force: true });
  }
});

describe("packages/analytics site-lifecycle", () => {
  test("deleteSiteAnalytics deletes all tables for target site and leaves sibling site 100% untouched", async () => {
    const { connection, db } = await createTeamDuckDB();
    const now = Date.UTC(2026, 5, 15, 12, 0, 0);

    // Seed native events & sessions for site-a and site-b
    await insertReceipts(connection, db, [
      receipt({ id: "e-a1", siteId: "site-a", receivedAt: now, visitorId: "v-a1", sequence: "1", pathname: "/home" }),
      receipt({ id: "e-a2", siteId: "site-a", receivedAt: now + 5000, visitorId: "v-a1", sequence: "2", pathname: "/pricing" }),
      receipt({ id: "e-b1", siteId: "site-b", receivedAt: now, visitorId: "v-b1", sequence: "3", pathname: "/docs" }),
    ]);

    // Seed bot events & detectors for both sites (use recent timestamps so insertBots doesn't prune them)
    const recentBotAt = Date.now() - 1000;
    await insertBots(connection, db, {
      id: "bot-batch-1",
      teamId: "team-1",
      events: [
        { id: "bot-a1", teamId: "team-1", siteId: "site-a", receivedAt: recentBotAt, name: "pageview", hostname: "a.com", pathname: "/", bot: "Googlebot", category: "crawler", detector: "both" },
        { id: "bot-b1", teamId: "team-1", siteId: "site-b", receivedAt: recentBotAt, name: "pageview", hostname: "b.com", pathname: "/", bot: "Bingbot", category: "crawler", detector: "plausible" },
      ],
    });

    // Seed import manifests, files, chunks, coverage, precedence, and all 10 imported_* tables for both sites
    for (const [impId, siteId] of [["imp-a", "site-a"], ["imp-b", "site-b"]] as const) {
      await connection.run(
        `INSERT INTO ${db}.import_manifests(id,site_id,timezone,source,state,created_at) VALUES (?,?, 'UTC', 'plausible-csv', 'published', ?)`,
        [impId, siteId, BigInt(now)],
      );
      await connection.run(
        `INSERT INTO ${db}.import_files(import_id,filename,dataset,start_date,end_date,columns_json,row_count) VALUES (?,'imported_visitors_20250101_20250101.csv','imported_visitors','2025-01-01','2025-01-01','["date","visitors"]',1)`,
        [impId],
      );
      await connection.run(
        `INSERT INTO ${db}.import_chunks VALUES (?,'imported_visitors_20250101_20250101.csv',0,'abc',1)`,
        [impId],
      );
      await connection.run(
        `INSERT INTO ${db}.source_coverage VALUES (?,?,'imported_visitors',1000,2000,'UTC')`,
        [impId, siteId],
      );
      await connection.run(
        `INSERT INTO ${db}.import_native_precedence VALUES (?,?,1000,2000)`,
        [impId, siteId],
      );
      await connection.run(
        `INSERT INTO ${db}.imported_visitors(import_id,file_id,row_index,date,visitors,visits,visit_duration,bounces,pageviews) VALUES (?,'f.csv',0,'2025-01-01',10,12,120,2,20)`,
        [impId],
      );
      await connection.run(
        `INSERT INTO ${db}.imported_pages(import_id,file_id,row_index,date,hostname,page,visitors,visits,pageviews) VALUES (?,'p.csv',0,'2025-01-01','example.com','/',10,12,20)`,
        [impId],
      );
    }

    // Seed CE migration staging tables for both sites
    for (const [ceId, siteId] of [["ce-a", "site-a"], ["ce-b", "site-b"]] as const) {
      await connection.run(
        `INSERT INTO ${db}.ce_manifests(id,site_id,state,created_at) VALUES (?,?,'ready',?)`,
        [ceId, siteId, BigInt(now)],
      );
      await connection.run(`INSERT INTO ${db}.ce_files VALUES (?,'events.ndjson',1,true)`, [ceId]);
      await connection.run(`INSERT INTO ${db}.ce_chunks VALUES (?,'events.ndjson',0,'sha',1)`, [ceId]);
      await connection.run(
        `INSERT INTO ${db}.ce_records(import_id,filename,row_index,source_table) VALUES (?,'events.ndjson',0,'events_v2')`,
        [ceId],
      );
    }

    // Seed optional repair audit tables
    await connection.run(`
      CREATE TABLE ${db}.dimension_repairs(id VARCHAR PRIMARY KEY,site_id VARCHAR,digest VARCHAR,receipt JSON,created_at BIGINT);
      CREATE TABLE ${db}.dimension_repair_rows(repair_id VARCHAR,kind VARCHAR,row_id VARCHAR,before_value JSON,PRIMARY KEY(repair_id,kind,row_id));
      CREATE TABLE ${db}.clock_repairs(id VARCHAR PRIMARY KEY,site_id VARCHAR,window_start BIGINT,window_end BIGINT,offset_ms BIGINT,digest VARCHAR,receipt JSON,created_at BIGINT);
      CREATE TABLE ${db}.clock_repair_rows(repair_id VARCHAR,kind VARCHAR,row_id VARCHAR,before_value JSON,after_value JSON,PRIMARY KEY(repair_id,kind,row_id));
    `);
    await connection.run(`INSERT INTO ${db}.dimension_repairs VALUES ('dr-a','site-a','d','{}',1),('dr-b','site-b','d','{}',1)`);
    await connection.run(`INSERT INTO ${db}.dimension_repair_rows VALUES ('dr-a','event','e-a1','{}'),('dr-b','event','e-b1','{}')`);
    await connection.run(`INSERT INTO ${db}.clock_repairs VALUES ('cr-a','site-a',1,2,10,'d','{}',1),('cr-b','site-b',1,2,10,'d','{}',1)`);
    await connection.run(`INSERT INTO ${db}.clock_repair_rows VALUES ('cr-a','event','e-a1','{}','{}'),('cr-b','event','e-b1','{}','{}')`);

    const deleted = await deleteSiteAnalytics(connection, db, "site-a");
    expect(deleted).toEqual({ events: 2, sessions: 1, bots: 1 });

    // Every site-a record is gone
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.events WHERE site_id='site-a'`)).toBe(0);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.sessions WHERE site_id='site-a'`)).toBe(0);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.bot_events WHERE site_id='site-a'`)).toBe(0);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.bot_event_detectors WHERE id='bot-a1'`)).toBe(0);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.import_manifests WHERE site_id='site-a'`)).toBe(0);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.import_files WHERE import_id='imp-a'`)).toBe(0);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.import_chunks WHERE import_id='imp-a'`)).toBe(0);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.imported_visitors WHERE import_id='imp-a'`)).toBe(0);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.imported_pages WHERE import_id='imp-a'`)).toBe(0);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.source_coverage WHERE site_id='site-a'`)).toBe(0);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.import_native_precedence WHERE site_id='site-a'`)).toBe(0);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.ce_manifests WHERE site_id='site-a'`)).toBe(0);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.ce_files WHERE import_id='ce-a'`)).toBe(0);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.ce_chunks WHERE import_id='ce-a'`)).toBe(0);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.ce_records WHERE import_id='ce-a'`)).toBe(0);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.dimension_repairs WHERE site_id='site-a'`)).toBe(0);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.dimension_repair_rows WHERE repair_id='dr-a'`)).toBe(0);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.clock_repairs WHERE site_id='site-a'`)).toBe(0);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.clock_repair_rows WHERE repair_id='cr-a'`)).toBe(0);

    // Sibling site-b is 100% untouched
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.events WHERE site_id='site-b'`)).toBe(1);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.sessions WHERE site_id='site-b'`)).toBe(1);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.bot_events WHERE site_id='site-b'`)).toBe(1);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.bot_event_detectors WHERE id='bot-b1'`)).toBe(1);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.import_manifests WHERE site_id='site-b'`)).toBe(1);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.imported_visitors WHERE import_id='imp-b'`)).toBe(1);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.ce_records WHERE import_id='ce-b'`)).toBe(1);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.dimension_repair_rows WHERE repair_id='dr-b'`)).toBe(1);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.clock_repair_rows WHERE repair_id='cr-b'`)).toBe(1);
  });

  test("pruneSiteRetention deletes only rows older than cutoff for target site", async () => {
    const { connection, db } = await createTeamDuckDB();
    const now = Date.UTC(2026, 6, 1, 0, 0, 0);
    const dayMs = 86_400_000;
    const oldAt = now - 100 * dayMs; // 100 days old -> expired for 90-day retention
    const freshAt = now - 10 * dayMs; // 10 days old -> kept for 90-day retention

    await insertReceipts(connection, db, [
      receipt({ id: "old-a", siteId: "site-a", receivedAt: oldAt, visitorId: "v1", sequence: "1" }),
      receipt({ id: "fresh-a", siteId: "site-a", receivedAt: freshAt, visitorId: "v2", sequence: "2" }),
      receipt({ id: "old-b", siteId: "site-b", receivedAt: oldAt, visitorId: "v3", sequence: "3" }),
    ]);

    // Insert bot events directly so we can control old timestamps cleanly
    await connection.run(
      `INSERT INTO ${db}.bot_events VALUES
        ('bot-old-a','site-a',?,'pageview','a.com','/','Bot','crawler'),
        ('bot-fresh-a','site-a',?,'pageview','a.com','/','Bot','crawler'),
        ('bot-old-b','site-b',?,'pageview','b.com','/','Bot','crawler')`,
      [BigInt(oldAt), BigInt(freshAt), BigInt(oldAt)],
    );
    await connection.run(
      `INSERT INTO ${db}.bot_event_detectors VALUES ('bot-old-a','both'),('bot-fresh-a','both'),('bot-old-b','both')`,
    );

    const result = await pruneSiteRetention(connection, db, "site-a", 90, now);
    expect(result).toEqual({
      siteId: "site-a",
      cutoff: now - 90 * dayMs,
      deletedEvents: 1,
      deletedSessions: 1,
      deletedBots: 1,
    });

    // Fresh site-a rows remain; old site-b rows remain!
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.events WHERE site_id='site-a'`)).toBe(1);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.sessions WHERE site_id='site-a'`)).toBe(1);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.bot_events WHERE site_id='site-a'`)).toBe(1);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.bot_event_detectors WHERE id='bot-old-a'`)).toBe(0);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.bot_event_detectors WHERE id='bot-fresh-a'`)).toBe(1);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.events WHERE site_id='site-b'`)).toBe(1);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.bot_events WHERE site_id='site-b'`)).toBe(1);
  });

  test("exportPlausibleCsvTables generates all 10 standard Plausible CSVs that re-import cleanly via @evumi/imports", async () => {
    const { connection, db } = await createTeamDuckDB();
    const start = Date.UTC(2026, 3, 1, 0, 0, 0);
    const end = Date.UTC(2026, 3, 3, 0, 0, 0);

    await insertReceipts(connection, db, [
      // Session 1: 2 pageviews (not bounce, 30s duration) + engagement + custom event with formula-like name
      receipt({
        id: "e1", siteId: "site-a", receivedAt: start + 3600_000, visitorId: "v1", sequence: "1",
        pathname: "/landing", source: "Google", referrer: "https://google.com/search?q=evumi",
        utmSource: "newsletter", utmMedium: "email", utmCampaign: "spring",
      }),
      receipt({
        id: "e2", siteId: "site-a", receivedAt: start + 3600_000 + 30_000, visitorId: "v1", sequence: "2",
        pathname: "/pricing", source: "Google",
      }),
      receipt({
        id: "e3", siteId: "site-a", receivedAt: start + 3600_000 + 31_000, visitorId: "v1", sequence: "3",
        name: "engagement", pathname: "/landing", scrollDepth: 80, engagementTime: 12_000, interactive: false,
      }),
      receipt({
        id: "e4", siteId: "site-a", receivedAt: start + 3600_000 + 32_000, visitorId: "v1", sequence: "4",
        name: "Outbound Link: Click", pathname: "/pricing",
        props: { url: "https://docs.example.com/guide", note: '=HYPERLINK("http://evil")' },
      }),
      // Session 2 on day 2: single pageview bounce
      receipt({
        id: "e5", siteId: "site-a", receivedAt: start + 86_400_000 + 7200_000, visitorId: "v2", sequence: "5",
        pathname: "/=formula,\"quoted\"", source: "", browser: "Safari", browserVersion: "17",
        os: "iOS", osVersion: "17.4", device: "Mobile", country: "DE", region: "Berlin", city: "Berlin", cityGeonameId: 2950159,
      }),
    ]);

    const exported = await exportPlausibleCsvTables(connection, db, "site-a", {
      start,
      end,
      timezone: "UTC",
    });

    expect(exported.startDate).toBe("2026-04-01");
    expect(exported.endDate).toBe("2026-04-02");
    expect(exported.files).toHaveLength(10);

    const expectedDatasets = Object.keys(schemas);
    expect(exported.files.map((f) => f.dataset)).toEqual(expectedDatasets);

    // Every single exported CSV must pass @evumi/imports readCsv() validation cleanly!
    for (const file of exported.files) {
      expect(file.filename).toBe(`${file.dataset}_20260401_20260402.csv`);
      const headerLine = file.csv.split("\r\n")[0]!;
      expect(headerLine).toBe(Object.keys(schemas[file.dataset as keyof typeof schemas]).join(","));

      const parsed = await readCsv(
        file.filename,
        Readable.from([Buffer.from(file.csv, "utf8")]),
        async () => {},
      );
      expect(parsed.rows).toBe(file.rows);
    }

    // Verify exact visitor metrics in imported_visitors
    const visitorsFile = exported.files.find((f) => f.dataset === "imported_visitors")!;
    expect(visitorsFile.rows).toBe(2);
    const visitorLines = visitorsFile.csv.trim().split("\r\n");
    // Day 1: 1 visitor, 1 visit, 32s duration (e4 at +32s), 0 bounces, 2 pageviews
    expect(visitorLines[1]).toBe("2026-04-01,1,1,32,0,2");
    // Day 2: 1 visitor, 1 visit, 0s duration, 1 bounce, 1 pageview
    expect(visitorLines[2]).toBe("2026-04-02,1,1,0,1,1");

    // Verify custom event link_url
    const customEvents = exported.files.find((f) => f.dataset === "imported_custom_events")!;
    expect(customEvents.rows).toBe(1);
    expect(customEvents.csv).toContain("Outbound Link: Click,https://docs.example.com/guide,,1,1");

    // Verify formula escaping + quote escaping helper
    expect(csvCell("=SUM(A1:A2)")).toBe("'=SUM(A1:A2)");
    expect(csvCell('hello, "world"\nnext')).toBe('"hello, ""world""\nnext"');
  });

  test("exportRawEvents supports CSV and NDJSON, enforces limit/truncation, and never emits IP/UA", async () => {
    const { connection, db } = await createTeamDuckDB();
    const start = Date.UTC(2026, 4, 1, 0, 0, 0);
    const end = Date.UTC(2026, 4, 2, 0, 0, 0);

    await insertReceipts(connection, db, [
      receipt({ id: "r1", siteId: "site-a", receivedAt: start + 1000, visitorId: "v1", sequence: "1", pathname: "/a", props: { plan: "pro" }, revenue: { amount: "19.990", currency: "USD" } }),
      receipt({ id: "r2", siteId: "site-a", receivedAt: start + 2000, visitorId: "v2", sequence: "2", pathname: "/b", name: "Signup" }),
      receipt({ id: "r3", siteId: "site-a", receivedAt: start + 3000, visitorId: "v3", sequence: "3", pathname: "/c" }),
    ]);

    const csvRes = await exportRawEvents(connection, db, "site-a", { start, end }, "csv", 2);
    expect(csvRes.rows).toBe(2);
    expect(csvRes.truncated).toBe(true);
    const header = csvRes.content.split("\r\n")[0]!;
    expect(header).not.toContain("ip");
    expect(header).not.toContain("user_agent");
    expect(header).toContain("timestamp");
    expect(header).toContain("revenue_amount");
    expect(csvRes.content).toContain("19.990");

    const ndjsonRes = await exportRawEvents(connection, db, "site-a", { start, end }, "ndjson", 10);
    expect(ndjsonRes.rows).toBe(3);
    expect(ndjsonRes.truncated).toBe(false);
    const lines = ndjsonRes.content.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(3);
    expect(lines[0].props).toEqual({ plan: "pro" });
    expect(lines[0].ip).toBeUndefined();
    expect(lines[0].user_agent).toBeUndefined();
  });

  test("exportFullBreakdownCsv exports beyond the 100-row dashboard pagination cap", async () => {
    const { connection, db } = await createTeamDuckDB();
    const start = Date.UTC(2026, 4, 1, 0, 0, 0);
    const end = Date.UTC(2026, 4, 2, 0, 0, 0);

    // Insert 125 distinct pages (more than the 100-row UI cap)
    const batch: Receipt[] = [];
    for (let i = 0; i < 125; i++) {
      batch.push(
        receipt({
          id: `p-${i}`,
          siteId: "site-a",
          receivedAt: start + (i + 1) * 1000,
          visitorId: `v-${i}`,
          sequence: String(i + 1),
          pathname: `/page-${String(i).padStart(3, "0")}`,
        }),
      );
    }
    await insertReceipts(connection, db, batch);

    const exported = await exportFullBreakdownCsv(
      connection,
      db,
      { teamId: "team-1", siteId: "site-a", start, end, timezone: "UTC" },
      { dimension: "page" },
    );

    expect(exported.rows).toBe(125);
    expect(exported.truncated).toBe(false);
    const lines = exported.csv.trim().split("\r\n");
    expect(lines[0]).toBe("name,visitors,pageviews,events,bounce_rate,visit_duration_seconds");
    expect(lines).toHaveLength(126); // header + 125 rows
  });

  test("pruneSiteRetention preserves CE-imported history and active sessions straddling cutoff", async () => {
    const { connection, db } = await createTeamDuckDB();
    const now = Date.UTC(2026, 6, 1, 0, 0, 0);
    const dayMs = 86_400_000;
    const cutoff = now - 90 * dayMs;
    const oldAt = cutoff - 10 * dayMs;

    await insertReceipts(connection, db, [
      // Fully expired native session -> pruned
      receipt({ id: "exp-1", siteId: "site-a", receivedAt: oldAt, visitorId: "v-exp", sequence: "1" }),
      // Straddling native session (started 5 min before cutoff, ended 5 min after cutoff) -> preserved intact!
      receipt({ id: "strad-1", siteId: "site-a", receivedAt: cutoff - 300_000, visitorId: "v-strad", sequence: "2", pathname: "/entry" }),
      receipt({ id: "strad-2", siteId: "site-a", receivedAt: cutoff + 300_000, visitorId: "v-strad", sequence: "3", pathname: "/next" }),
    ]);

    // Insert old CE-imported event & session older than cutoff -> MUST be preserved!
    await connection.run(
      `INSERT INTO ${db}.sessions (
        id, site_id, visitor_id, latest_visitor_id, started_at, last_at, last_behavior_at,
        pageviews, events, is_bounce, entry_page, exit_page, source, import_id
      ) VALUES ('ce-sess-1', 'site-a', 'v-ce', 'v-ce', ?, ?, ?, 1, 1, true, '/ce', '/ce', '', 'ce-imp-1')`,
      [BigInt(oldAt), BigInt(oldAt), BigInt(oldAt)],
    );
    await connection.run(
      `INSERT INTO ${db}.events (
        id, site_id, received_at, sequence, visitor_id, session_id, name,
        hostname, pathname, props, interactive, referrer, source,
        utm_source, utm_medium, utm_campaign, utm_content, utm_term,
        browser, os, device, country, scroll_depth, engagement_time,
        source_id, import_id
      ) VALUES (
        'ce-evt-1', 'site-a', ?, 0, 'v-ce', 'ce-sess-1', 'pageview',
        'example.com', '/ce', '{}', true, '', '',
        '', '', '', '', '',
        'Chrome', 'macOS', 'Desktop', 'US', NULL, 0,
        'plausible-ce', 'ce-imp-1'
      )`,
      [BigInt(oldAt)],
    );

    const result = await pruneSiteRetention(connection, db, "site-a", 90, now);
    expect(result).toEqual({
      siteId: "site-a",
      cutoff,
      deletedEvents: 1,
      deletedSessions: 1,
      deletedBots: 0,
    });

    // CE event & session remain intact
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.events WHERE id='ce-evt-1'`)).toBe(1);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.sessions WHERE id='ce-sess-1'`)).toBe(1);
    // Straddling session & BOTH of its events remain intact
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.events WHERE id IN ('strad-1','strad-2')`)).toBe(2);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.sessions WHERE visitor_id='v-strad'`)).toBe(1);
    // Expired native event & session are gone
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.events WHERE id='exp-1'`)).toBe(0);
  });

  test("pruneSiteRetention preserves sessions and their events when an attached payment or diagnostic event survives past cutoff", async () => {
    const { connection, db } = await createTeamDuckDB();
    const now = Date.UTC(2026, 6, 1, 0, 0, 0);
    const dayMs = 86_400_000;
    const cutoff = now - 90 * dayMs;

    await insertReceipts(connection, db, [
      // Pageview 5 min before cutoff -> sessions.last_at = cutoff - 5m (< cutoff).
      receipt({ id: "pre-pv", siteId: "site-a", receivedAt: cutoff - 300_000, visitorId: "v-att", sequence: "1", pathname: "/pricing" }),
      // Attached payment webhook 5 min AFTER cutoff -> attaches to the session without extending sessions.last_at.
      receipt({
        id: "post-pay", siteId: "site-a", receivedAt: cutoff + 300_000, visitorId: "v-att", sequence: "2",
        name: "Payment", pathname: "", interactive: false, paymentWebhook: true,
        origin: { at: cutoff - 240_000, visitorIds: ["v-att"] },
        revenue: { amount: "49.00", currency: "USD" },
      }),
      // Attached diagnostic error 6 min AFTER cutoff.
      receipt({
        id: "post-err", siteId: "site-a", receivedAt: cutoff + 360_000, visitorId: "v-att", sequence: "3",
        name: "JavaScript Error", pathname: "/pricing", interactive: false,
        props: { fingerprint: "0123456789abcdef", origin: "own" },
      }),
    ]);

    const first = await pruneSiteRetention(connection, db, "site-a", 90, now);
    expect(first).toMatchObject({ deletedEvents: 0, deletedSessions: 0 });
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.events WHERE site_id='site-a'`)).toBe(3);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.sessions WHERE site_id='site-a'`)).toBe(1);

    // Once cutoff moves past the attached events, the session and all of its events are cleanly pruned together.
    const later = await pruneSiteRetention(connection, db, "site-a", 90, now + dayMs);
    expect(later).toMatchObject({ deletedEvents: 3, deletedSessions: 1 });
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.events WHERE site_id='site-a'`)).toBe(0);
    expect(await countTable(connection, `SELECT count(*)::VARCHAR n FROM ${db}.sessions WHERE site_id='site-a'`)).toBe(0);
  });

  test("exportPlausibleCsvTables preserves formula-prefixed values, excludes Day-2 engagement ghosts, respects precedence, and handles midnight DST fallback", async () => {
    const { connection, db } = await createTeamDuckDB();
    const start = Date.UTC(2026, 3, 1, 0, 0, 0);
    const day2 = start + 86_400_000;
    const end = start + 2 * 86_400_000;

    await insertReceipts(connection, db, [
      // Day 1 late pageview on /article + Day 2 early engagement ping only (must NOT create ghost Day 2 visit!)
      receipt({
        id: "d1-pv", siteId: "site-a", receivedAt: day2 - 60_000, visitorId: "v1", sequence: "1",
        pathname: "/article", source: "@handle", utmCampaign: "-spring",
      }),
      receipt({
        id: "d2-eng", siteId: "site-a", receivedAt: day2 + 60_000, visitorId: "v1", sequence: "2",
        name: "engagement", pathname: "/article", scrollDepth: 90, engagementTime: 15_000, interactive: false,
      }),
      // Custom event starting with '+' (must NOT get prefixed with ' in Plausible ZIP archive!)
      receipt({
        id: "d1-plus", siteId: "site-a", receivedAt: day2 - 30_000, visitorId: "v1", sequence: "3",
        name: "+1 Upvote", pathname: "/article",
      }),
      // Native event shadowed by import_native_precedence -> must be excluded from Plausible export!
      receipt({
        id: "d1-shadowed", siteId: "site-a", receivedAt: start + 1000, visitorId: "v-shadow", sequence: "4",
        pathname: "/shadowed",
      }),
    ]);

    await connection.run(
      `INSERT INTO ${db}.import_native_precedence VALUES ('ga4-1', 'site-a', ?, ?)`,
      [BigInt(start), BigInt(start + 3600_000)],
    );

    const exported = await exportPlausibleCsvTables(connection, db, "site-a", {
      start,
      end,
      timezone: "UTC",
    });

    // All 10 files re-import cleanly via @evumi/imports
    for (const file of exported.files) {
      const parsed = await readCsv(
        file.filename,
        Readable.from([Buffer.from(file.csv, "utf8")]),
        async () => {},
      );
      expect(parsed.rows).toBe(file.rows);
    }

    // Values starting with '@', '-', '+' are NOT corrupted with leading single-quote
    const sourcesFile = exported.files.find((f) => f.dataset === "imported_sources")!;
    expect(sourcesFile.csv).toContain(",@handle,");
    expect(sourcesFile.csv).toContain(",-spring,");
    expect(sourcesFile.csv).not.toContain("'@handle");
    expect(sourcesFile.csv).not.toContain("'-spring");

    const customEventsFile = exported.files.find((f) => f.dataset === "imported_custom_events")!;
    expect(customEventsFile.csv).toContain(",+1 Upvote,");
    expect(customEventsFile.csv).not.toContain("'+1 Upvote");

    // imported_pages: NO ghost Day-2 row from engagement-only ping, and NO shadowed /shadowed row!
    const pagesFile = exported.files.find((f) => f.dataset === "imported_pages")!;
    expect(pagesFile.rows).toBe(1);
    expect(pagesFile.csv).toContain("2026-04-01,example.com,/article,1,1,1,");
    expect(pagesFile.csv).not.toContain("2026-04-02");
    expect(pagesFile.csv).not.toContain("/shadowed");

    // DST fall-back tests (America/Havana + America/New_York on 2026-11-01, where
    // localTimestampSQL expands a multi-segment CASE expression across the transition!)
    for (const [tzSite, timezone, dstStart, dstEnd] of [
      ["site-hav", "America/Havana", Date.UTC(2026, 10, 1, 4, 30, 0), Date.UTC(2026, 10, 1, 6, 30, 0)],
      ["site-nyc", "America/New_York", Date.UTC(2026, 10, 1, 4, 30, 0), Date.UTC(2026, 10, 1, 7, 30, 0)],
    ] as const) {
      await insertReceipts(connection, db, [
        receipt({ id: `${tzSite}-1`, siteId: tzSite, receivedAt: dstStart + 1000, visitorId: `${tzSite}-v1`, sequence: "1" }),
        receipt({ id: `${tzSite}-2`, siteId: tzSite, receivedAt: dstStart + 3600_000, visitorId: `${tzSite}-v2`, sequence: "2" }),
      ]);
      const dstExport = await exportPlausibleCsvTables(connection, db, tzSite, {
        start: dstStart,
        end: dstEnd,
        timezone,
      });
      for (const file of dstExport.files) {
        const parsed = await readCsv(
          file.filename,
          Readable.from([Buffer.from(file.csv, "utf8")]),
          async () => {},
        );
        expect(parsed.rows).toBe(file.rows);
      }
    }
  });

  test("exportRawEvents strips hiddenProperties from props in both CSV and NDJSON", async () => {
    const { connection, db } = await createTeamDuckDB();
    const start = Date.UTC(2026, 4, 1, 0, 0, 0);
    const end = Date.UTC(2026, 4, 2, 0, 0, 0);

    await insertReceipts(connection, db, [
      receipt({
        id: "h1",
        siteId: "site-a",
        receivedAt: start + 1000,
        visitorId: "v1",
        sequence: "1",
        props: { plan: "pro", secret: "top-secret", token: "abc123" },
      }),
    ]);

    const ndjsonRes = await exportRawEvents(
      connection,
      db,
      "site-a",
      { start, end },
      "ndjson",
      10,
      ["secret", "token"],
    );
    const parsed = JSON.parse(ndjsonRes.content.trim());
    expect(parsed.props).toEqual({ plan: "pro" });

    const csvRes = await exportRawEvents(
      connection,
      db,
      "site-a",
      { start, end },
      "csv",
      10,
      ["secret"],
    );
    expect(csvRes.content).not.toContain("top-secret");
    expect(csvRes.content).toContain("plan");
    expect(csvRes.content).toContain("token");

    await expect(
      exportRawEvents(connection, db, "site-a", { start, end }, "ndjson", 10, [123 as never]),
    ).rejects.toThrow("hiddenProperties");
  });

  test("exportFullBreakdownCsv includes page engagement and revenue columns when present", async () => {
    const { connection, db } = await createTeamDuckDB();
    const start = Date.UTC(2026, 4, 1, 0, 0, 0);
    const end = Date.UTC(2026, 4, 2, 0, 0, 0);

    await insertReceipts(connection, db, [
      receipt({
        id: "b-pv",
        siteId: "site-a",
        receivedAt: start + 1000,
        visitorId: "v1",
        sequence: "1",
        pathname: "/pricing",
        source: "Google",
      }),
      receipt({
        id: "b-eng",
        siteId: "site-a",
        receivedAt: start + 5000,
        visitorId: "v1",
        sequence: "2",
        name: "engagement",
        pathname: "/pricing",
        scrollDepth: 85,
        engagementTime: 12_000,
        interactive: false,
      }),
      receipt({
        id: "b-buy",
        siteId: "site-a",
        receivedAt: start + 8000,
        visitorId: "v1",
        sequence: "3",
        name: "Purchase",
        pathname: "/pricing",
        source: "Google",
        revenue: { amount: "49.50", currency: "USD" },
      }),
    ]);

    const pageExport = await exportFullBreakdownCsv(
      connection,
      db,
      { teamId: "team-1", siteId: "site-a", start, end, timezone: "UTC" },
      { dimension: "page" },
    );
    const pageLines = pageExport.csv.trim().split("\r\n");
    expect(pageLines[0]).toBe(
      "name,visitors,pageviews,events,bounce_rate,visit_duration_seconds,time_on_page_seconds,scroll_depth_percent,revenue_total,revenue_currency",
    );
    expect(pageLines[1]).toContain("/pricing,1,1,1,0,7,12,85,49.5,USD");

    const sourceExport = await exportFullBreakdownCsv(
      connection,
      db,
      { teamId: "team-1", siteId: "site-a", start, end, timezone: "UTC" },
      { dimension: "source" },
    );
    const sourceLines = sourceExport.csv.trim().split("\r\n");
    expect(sourceLines[0]).toBe(
      "name,visitors,pageviews,events,bounce_rate,visit_duration_seconds,revenue_total,revenue_currency",
    );
    expect(sourceLines[1]).toContain("Google,1,1,2,0,7,49.5,USD");
  });
});
