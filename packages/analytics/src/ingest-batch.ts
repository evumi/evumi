import { decimalValue, type DuckDBAppender, type DuckDBConnection, type DuckDBValue } from "@duckdb/node-api";
import { DELIVERY_QUEUE_LIMIT_MS, ERROR_EVENT_NAME, UNATTRIBUTED_PAYMENT_SOURCE, WEB_VITALS_EVENT_NAME, type Receipt } from "@evumi/shared";

import { checkpointCatalog } from "./checkpoint";
import { visitorKey, type AppenderTablePlan, type ColumnSpec, type TeamIngestCache } from "./ingest-cache";
import type { NativeMutation } from "./native-mutations";
import { SESSION_WINDOW_MS, NON_TRAFFIC_EVENT_NAMES, classifyAcquisitionChannel, excludeNonTrafficSQL } from "./report-sql";
import type { RollupIngestDelta } from "./rollup";
const NON_TRAFFIC_SET = new Set<string>(NON_TRAFFIC_EVENT_NAMES);
type Row = Record<string, any>;
const attributionKeys = [
  "referrer",
  "utmSource",
  "utmMedium",
  "utmCampaign",
  "utmContent",
  "utmTerm",
  "browser",
  "browserVersion",
  "os",
  "osVersion",
  "device",
  "country",
  "region",
  "regionCode",
  "city",
  "cityGeonameId",
  "latitude",
  "longitude",
] as const;
export const attributionColumns = [
  "referrer",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
  "browser",
  "browser_version",
  "os",
  "os_version",
  "device",
  "country",
  "region",
  "region_code",
  "city",
  "city_geoname_id",
  "latitude",
  "longitude",
];
export const sessionTypes = {
  id: "VARCHAR",
  site_id: "VARCHAR",
  visitor_id: "VARCHAR",
  latest_visitor_id: "VARCHAR",
  started_at: "BIGINT",
  last_at: "BIGINT",
  last_behavior_at: "BIGINT",
  pageviews: "BIGINT",
  events: "BIGINT",
  is_bounce: "BOOLEAN",
  entry_page: "VARCHAR",
  exit_page: "VARCHAR",
  source: "VARCHAR",
  attribution: "JSON",
};
export const eventTypes = {
  id: "VARCHAR",
  site_id: "VARCHAR",
  received_at: "BIGINT",
  sequence: "BIGINT",
  visitor_id: "VARCHAR",
  session_id: "VARCHAR",
  name: "VARCHAR",
  hostname: "VARCHAR",
  pathname: "VARCHAR",
  props: "JSON",
  interactive: "BOOLEAN",
  referrer: "VARCHAR",
  source: "VARCHAR",
  utm_source: "VARCHAR",
  utm_medium: "VARCHAR",
  utm_campaign: "VARCHAR",
  utm_content: "VARCHAR",
  utm_term: "VARCHAR",
  browser: "VARCHAR",
  os: "VARCHAR",
  device: "VARCHAR",
  country: "VARCHAR",
  scroll_depth: "INTEGER",
  engagement_time: "BIGINT",
  revenue_amount: "DECIMAL(18,3)",
  revenue_currency: "VARCHAR",
  region: "VARCHAR",
  city: "VARCHAR",
  latitude: "DOUBLE",
  longitude: "DOUBLE",
  region_code: "VARCHAR",
  city_geoname_id: "BIGINT",
  browser_version: "VARCHAR",
  os_version: "VARCHAR",
};
const jsonRows = "SELECT r.* FROM (SELECT unnest(from_json(?, ?)) r)";
/**
 * Copies of one receipt carry receivedAt = server time - queue age, so they differ only
 * by delivery latency, and the tracker stops retrying at DELIVERY_QUEUE_LIMIT_MS.
 * Twice that limit leaves margin without scanning more history than needed.
 */
export const receiptWindow = 2 * DELIVERY_QUEUE_LIMIT_MS;
/** A token is issued while its page is open, so its visit began before it, give or take clock and delivery order. */
const originSkew = 5 * 60_000;
/** The visitor hashes of a payment's origin, or null when the receipt has none or it is malformed. */
function validOrigin(origin: Receipt["origin"]): string[] | null {
  if (!origin || !Number.isSafeInteger(origin.at) || !Array.isArray(origin.visitorIds)) return null;
  const ids = origin.visitorIds.filter((id) => typeof id === "string" && id.length > 0 && id.length <= 64).slice(0, 4);
  return ids.length ? ids : null;
}
export const INGEST_BATCH_RETENTION_MS = 30 * 86_400_000;

const EVENTS_STANDARD_COLUMNS = [
  "id", "site_id", "received_at", "sequence", "visitor_id", "session_id", "name",
  "hostname", "pathname", "props", "interactive", "referrer", "source",
  "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term",
  "browser", "os", "device", "country", "scroll_depth", "engagement_time",
  "revenue_amount", "revenue_currency", "order_quality", "source_id", "import_id",
  "region", "city", "latitude", "longitude", "region_code",
  "interactive_known", "browser_version", "os_version", "region2",
  "city_geoname_id", "acquisition_channel", "revenue_reporting_amount", "revenue_reporting_currency",
] as const;

const SESSIONS_STANDARD_COLUMNS = [
  "id", "site_id", "visitor_id", "latest_visitor_id",
  "started_at", "last_at", "last_behavior_at",
  "pageviews", "events", "is_bounce",
  "entry_page", "exit_page", "source",
  "import_id", "attribution",
] as const;

const MAX_DECIMAL_18_3 = 999_999_999_999_999_999n;

/** Exact decimal(18,3) string/number parser to scaled bigint without float drift. */
function parseDecimal18_3(raw: string | number): bigint {
  if (typeof raw === "number" && !Number.isFinite(raw)) {
    throw new Error(`Invalid DECIMAL(18,3) value: ${raw}`);
  }
  const s = typeof raw === "number" ? raw.toFixed(3) : String(raw).trim();
  const neg = s.startsWith("-");
  const clean = neg || s.startsWith("+") ? s.slice(1) : s;
  const dot = clean.indexOf(".");
  if (dot >= 0 && clean.indexOf(".", dot + 1) >= 0) {
    throw new Error(`Invalid DECIMAL(18,3) value: ${s}`);
  }
  const intRaw = dot < 0 ? clean : clean.slice(0, dot);
  const fracRaw = dot < 0 ? "" : clean.slice(dot + 1);
  if ((!intRaw && !fracRaw) || (intRaw && !/^\d+$/.test(intRaw)) || (fracRaw && !/^\d+$/.test(fracRaw))) {
    throw new Error(`Invalid DECIMAL(18,3) value: ${s}`);
  }
  const intPart = intRaw || "0";
  const frac3 = (fracRaw + "000").slice(0, 3);
  let scaled = BigInt(intPart) * 1000n + BigInt(frac3);
  if (fracRaw.length > 3 && fracRaw.charCodeAt(3) >= 53) scaled += 1n;
  if (scaled > MAX_DECIMAL_18_3) {
    throw new Error(`DECIMAL(18,3) value out of range: ${s}`);
  }
  return neg ? -scaled : scaled;
}

function appendStringOrNull(app: DuckDBAppender, v: unknown) {
  if (v === null || v === undefined) app.appendNull();
  else app.appendVarchar(typeof v === "string" ? v : String(v));
}

function appendJsonOrNull(app: DuckDBAppender, v: unknown) {
  if (v === null || v === undefined) app.appendNull();
  else app.appendVarchar(typeof v === "string" ? v : JSON.stringify(v));
}

function appendBigIntOrNull(app: DuckDBAppender, v: unknown) {
  if (v === null || v === undefined) app.appendNull();
  else app.appendBigInt(typeof v === "bigint" ? v : BigInt(v as string | number));
}

function appendGenericValue(app: DuckDBAppender, col: ColumnSpec, row: Row) {
  if (!(col.name in row)) {
    if (col.hasDefault) app.appendDefault();
    else app.appendNull();
    return;
  }
  const v = row[col.name];
  if (v === null || v === undefined) {
    app.appendNull();
    return;
  }
  const t = col.dataType;
  if (t === "VARCHAR") app.appendVarchar(typeof v === "string" ? v : String(v));
  else if (t === "JSON") app.appendVarchar(typeof v === "string" ? v : JSON.stringify(v));
  else if (t === "BIGINT") app.appendBigInt(typeof v === "bigint" ? v : BigInt(v));
  else if (t === "INTEGER") app.appendInteger(Number(v));
  else if (t === "UINTEGER") app.appendUInteger(Number(v));
  else if (t === "DOUBLE") app.appendDouble(Number(v));
  else if (t === "BOOLEAN") app.appendBoolean(Boolean(v));
  else if (t === "DECIMAL(18,3)") app.appendDecimal(decimalValue(parseDecimal18_3(v), 18, 3));
  else app.appendVarchar(String(v));
}

async function resolveTablePlan(
  connection: DuckDBConnection,
  db: string,
  table: string,
  cache?: Map<string, AppenderTablePlan>,
): Promise<AppenderTablePlan | null> {
  const cacheKey = `${db}.${table}`;
  const cached = cache?.get(cacheKey);
  if (cached) return cached;
  let cols = (
    await connection.runAndReadAll(
      `SELECT column_name, data_type, column_default, is_nullable FROM duckdb_columns()
       WHERE database_name=? AND schema_name='main' AND table_name=? ORDER BY column_index`,
      [db, table],
    )
  ).getRowObjectsJson() as Row[];
  let catalog: string | null = db;
  let schema: string | null = "main";
  if (!cols.length) {
    cols = (
      await connection.runAndReadAll(
        `SELECT column_name, data_type, column_default, is_nullable FROM duckdb_columns()
         WHERE schema_name=? AND database_name=current_database() AND table_name=? ORDER BY column_index`,
        [db, table],
      )
    ).getRowObjectsJson() as Row[];
    if (!cols.length) return null;
    catalog = null;
    schema = db;
  }
  const columns: ColumnSpec[] = cols.map((c) => ({
    name: String(c.column_name),
    dataType: String(c.data_type).toUpperCase(),
    hasDefault: c.column_default !== null && c.column_default !== undefined,
    nullable: Boolean(c.is_nullable),
  }));
  const matches = (expected: readonly string[]) =>
    columns.length === expected.length && columns.every((c, i) => c.name === expected[i]);
  const fastKind =
    table === "events" && matches(EVENTS_STANDARD_COLUMNS)
      ? "events_v1"
      : table === "sessions" && matches(SESSIONS_STANDARD_COLUMNS)
        ? "sessions_v1"
        : "generic";
  const plan: AppenderTablePlan = { catalog, schema, columns, fastKind };
  cache?.set(cacheKey, plan);
  return plan;
}

function appendEventRowFast(app: DuckDBAppender, r: Row) {
  appendStringOrNull(app, r.id);
  appendStringOrNull(app, r.site_id);
  appendBigIntOrNull(app, r.received_at);
  appendBigIntOrNull(app, r.sequence);
  appendStringOrNull(app, r.visitor_id);
  appendStringOrNull(app, r.session_id);
  appendStringOrNull(app, r.name);
  appendStringOrNull(app, r.hostname);
  appendStringOrNull(app, r.pathname);
  appendJsonOrNull(app, r.props);
  if (r.interactive === null || r.interactive === undefined) app.appendNull();
  else app.appendBoolean(Boolean(r.interactive));
  appendStringOrNull(app, r.referrer);
  appendStringOrNull(app, r.source);
  appendStringOrNull(app, r.utm_source);
  appendStringOrNull(app, r.utm_medium);
  appendStringOrNull(app, r.utm_campaign);
  appendStringOrNull(app, r.utm_content);
  appendStringOrNull(app, r.utm_term);
  appendStringOrNull(app, r.browser);
  appendStringOrNull(app, r.os);
  appendStringOrNull(app, r.device);
  appendStringOrNull(app, r.country);
  if (r.scroll_depth === null || r.scroll_depth === undefined) app.appendNull();
  else app.appendInteger(Number(r.scroll_depth));
  appendBigIntOrNull(app, r.engagement_time);
  if (r.revenue_amount === null || r.revenue_amount === undefined) app.appendNull();
  else app.appendDecimal(decimalValue(parseDecimal18_3(r.revenue_amount), 18, 3));
  appendStringOrNull(app, r.revenue_currency);
  // order_quality, source_id, import_id
  app.appendDefault();
  app.appendDefault();
  app.appendNull();
  // region, city, latitude, longitude, region_code
  appendStringOrNull(app, r.region ?? "");
  appendStringOrNull(app, r.city ?? "");
  if (r.latitude === null || r.latitude === undefined) app.appendNull();
  else app.appendDouble(Number(r.latitude));
  if (r.longitude === null || r.longitude === undefined) app.appendNull();
  else app.appendDouble(Number(r.longitude));
  appendStringOrNull(app, r.region_code ?? "");
  // interactive_known, browser_version, os_version, region2, city_geoname_id, acquisition_channel, revenue_reporting_*
  app.appendDefault();
  appendStringOrNull(app, r.browser_version ?? "");
  appendStringOrNull(app, r.os_version ?? "");
  app.appendDefault();
  if (r.city_geoname_id === null || r.city_geoname_id === undefined) app.appendNull();
  else app.appendUInteger(Number(r.city_geoname_id));
  appendStringOrNull(app, classifyAcquisitionChannel(r.utm_medium, r.source));
  app.appendNull();
  app.appendNull();
  app.endRow();
}

function appendSessionRowFast(app: DuckDBAppender, r: Row) {
  appendStringOrNull(app, r.id);
  appendStringOrNull(app, r.site_id);
  appendStringOrNull(app, r.visitor_id);
  appendStringOrNull(app, r.latest_visitor_id);
  appendBigIntOrNull(app, r.started_at);
  appendBigIntOrNull(app, r.last_at);
  appendBigIntOrNull(app, r.last_behavior_at);
  appendBigIntOrNull(app, r.pageviews);
  appendBigIntOrNull(app, r.events);
  if (r.is_bounce === null || r.is_bounce === undefined) app.appendNull();
  else app.appendBoolean(Boolean(r.is_bounce));
  appendStringOrNull(app, r.entry_page);
  appendStringOrNull(app, r.exit_page);
  appendStringOrNull(app, r.source);
  // import_id
  app.appendNull();
  // attribution (JSON)
  appendJsonOrNull(app, r.attribution);
  app.endRow();
}

/** Builds an IN predicate using inline `?` placeholders for small lists or JSON unnest for large lists. */
function inListSQL(values: readonly string[]): { sql: string; args: DuckDBValue[] } {
  if (values.length <= 64) {
    return { sql: `(${values.map(() => "?").join(",")})`, args: [...values] };
  }
  return { sql: `(SELECT unnest(from_json(?, '["VARCHAR"]')))`, args: [JSON.stringify(values)] };
}

/**
 * Events once had a VARCHAR primary key. Its ART index grows with every event,
 * must stay in memory for inserts and exhausted a 256MB limit at about 3M events.
 * The constraint itself marks the pending rebuild, so no schema_migrations version
 * is added: native online migration compares that table between releases.
 */
export async function eventsHavePrimaryKey(connection: DuckDBConnection, db: string) {
  return (await connection.runAndReadAll(`SELECT 1 FROM duckdb_constraints() WHERE database_name=? AND schema_name='main' AND table_name='events' AND constraint_type='PRIMARY KEY'`, [db])).getRows().length > 0;
}

/**
 * Rebuilds events once without the primary key, keeping every column, default and
 * NOT NULL, in one transaction. Returns the rows copied, or null when already done.
 */
export async function dropEventsPrimaryKey(connection: DuckDBConnection, db: string): Promise<number | null> {
  const rows = async (sql: string, values: DuckDBValue[] = []) =>
    (await connection.runAndReadAll(sql, values)).getRowObjectsJson() as Row[];
  if (!(await eventsHavePrimaryKey(connection, db))) return null;
  const columns = await rows(`SELECT column_name,data_type,column_default,is_nullable FROM duckdb_columns() WHERE database_name=? AND schema_name='main' AND table_name='events' ORDER BY column_index`, [db]);
  const ident = (name: string) => '"' + name.replaceAll('"', '""') + '"';
  const ddl = columns.map((c) => `${ident(c.column_name)} ${c.data_type}${c.column_default === null ? "" : ` DEFAULT ${c.column_default}`}${c.is_nullable ? "" : " NOT NULL"}`).join(",");
  const names = columns.map((c) => ident(c.column_name)).join(",");
  await connection.run("BEGIN TRANSACTION");
  let copied: number;
  try {
    await connection.run(`DROP TABLE IF EXISTS ${db}.events_rebuild`);
    await connection.run(`CREATE TABLE ${db}.events_rebuild (${ddl})`);
    await connection.run(`INSERT INTO ${db}.events_rebuild (${names}) SELECT ${names} FROM ${db}.events`);
    await connection.run(`DROP TABLE ${db}.events`);
    await connection.run(`ALTER TABLE ${db}.events_rebuild RENAME TO events`);
    copied = Number((await rows(`SELECT count(*)::VARCHAR n FROM ${db}.events`))[0]!.n);
    await connection.run("COMMIT");
  } catch (error) {
    await connection.run("ROLLBACK").catch(() => {});
    throw error;
  }
  await checkpointCatalog(connection, db);
  return copied;
}

/**
 * Sessions once carried both an id VARCHAR PRIMARY KEY and a sessions_visitor ART
 * index. Both stay resident in memory on updates and can exhaust the 256MB limit on
 * multi-million-session databases. The constraint/index metadata marks the pending
 * rebuild without changing schema_migrations.
 */
export async function sessionsHaveIndexes(connection: DuckDBConnection, db: string) {
  const hasPk = (await connection.runAndReadAll(`SELECT 1 FROM duckdb_constraints() WHERE database_name=? AND schema_name='main' AND table_name='sessions' AND constraint_type='PRIMARY KEY'`, [db])).getRows().length > 0;
  if (hasPk) return true;
  return (await connection.runAndReadAll(`SELECT 1 FROM duckdb_indexes() WHERE database_name=? AND schema_name='main' AND table_name='sessions'`, [db])).getRows().length > 0;
}

/**
 * Rebuilds sessions once without primary key or secondary ART indexes, preserving
 * every column, default and NOT NULL, in one transaction. Returns row count, or null
 * when already clean.
 */
export async function dropSessionsIndexes(connection: DuckDBConnection, db: string): Promise<number | null> {
  const rows = async (sql: string, values: DuckDBValue[] = []) =>
    (await connection.runAndReadAll(sql, values)).getRowObjectsJson() as Row[];
  const hasPk = (await connection.runAndReadAll(`SELECT 1 FROM duckdb_constraints() WHERE database_name=? AND schema_name='main' AND table_name='sessions' AND constraint_type='PRIMARY KEY'`, [db])).getRows().length > 0;
  const indexes = await rows(`SELECT index_name FROM duckdb_indexes() WHERE database_name=? AND schema_name='main' AND table_name='sessions' AND NOT is_primary`, [db]);
  if (!hasPk && !indexes.length) return null;
  const ident = (name: string) => '"' + name.replaceAll('"', '""') + '"';
  const columns = hasPk
    ? await rows(`SELECT column_name,data_type,column_default,is_nullable FROM duckdb_columns() WHERE database_name=? AND schema_name='main' AND table_name='sessions' ORDER BY column_index`, [db])
    : [];
  const ddl = columns.map((c) => `${ident(c.column_name)} ${c.data_type}${c.column_default === null ? "" : ` DEFAULT ${c.column_default}`}${c.is_nullable ? "" : " NOT NULL"}`).join(",");
  const names = columns.map((c) => ident(c.column_name)).join(",");
  await connection.run("BEGIN TRANSACTION");
  let copied: number;
  try {
    if (hasPk) {
      await connection.run(`DROP TABLE IF EXISTS ${db}.sessions_rebuild`);
      await connection.run(`CREATE TABLE ${db}.sessions_rebuild (${ddl})`);
      await connection.run(`INSERT INTO ${db}.sessions_rebuild (${names}) SELECT ${names} FROM ${db}.sessions`);
    }
    for (const index of indexes) {
      await connection.run(`DROP INDEX IF EXISTS ${db}.${ident(index.index_name)}`);
    }
    if (hasPk) {
      await connection.run(`DROP TABLE ${db}.sessions`);
      await connection.run(`ALTER TABLE ${db}.sessions_rebuild RENAME TO sessions`);
    }
    copied = Number((await rows(`SELECT count(*)::VARCHAR n FROM ${db}.sessions`))[0]!.n);
    await connection.run("COMMIT");
  } catch (error) {
    await connection.run("ROLLBACK").catch(() => {});
    throw error;
  }
  await checkpointCatalog(connection, db);
  return copied;
}

export async function hasExpiredIngestBatches(connection: DuckDBConnection, db: string, cutoff = Date.now() - INGEST_BATCH_RETENTION_MS) {
  return (await connection.runAndReadAll(`SELECT 1 FROM ${db}.ingest_batches WHERE committed_at<? LIMIT 1`, [BigInt(cutoff)])).getRows().length > 0;
}

/**
 * Prunes ingest_batches older than retention so its primary-key ART index remains bounded.
 * Callers must fence native migration before invoking so baseline fingerprints stay intact.
 */
export async function pruneIngestBatches(connection: DuckDBConnection, db: string, cutoff = Date.now() - INGEST_BATCH_RETENTION_MS): Promise<number> {
  const rows = (await connection.runAndReadAll(`SELECT count(*)::VARCHAR n FROM ${db}.ingest_batches WHERE committed_at<?`, [BigInt(cutoff)])).getRowObjectsJson() as Row[];
  const expired = Number(rows[0]!.n);
  if (!expired) return 0;
  await connection.run("BEGIN TRANSACTION");
  try {
    await connection.run(`DELETE FROM ${db}.ingest_batches WHERE committed_at<?`, [BigInt(cutoff)]);
    await connection.run("COMMIT");
  } catch (error) {
    await connection.run("ROLLBACK").catch(() => {});
    throw error;
  }
  await checkpointCatalog(connection, db);
  return expired;
}
export async function writeNativeRows(
  connection: DuckDBConnection,
  db: string,
  table: string,
  types: Record<string, string>,
  data: Row[],
  upsert = false,
  tablePlans?: Map<string, AppenderTablePlan>,
) {
  if (!data.length) return;
  if (!upsert && typeof connection.createAppender === "function") {
    const plan = await resolveTablePlan(connection, db, table, tablePlans);
    if (plan) {
      const app = await connection.createAppender(table, plan.schema, plan.catalog);
      try {
        if (plan.fastKind === "events_v1") {
          for (let i = 0; i < data.length; i++) appendEventRowFast(app, data[i]!);
        } else if (plan.fastKind === "sessions_v1") {
          for (let i = 0; i < data.length; i++) appendSessionRowFast(app, data[i]!);
        } else {
          const cols = plan.columns;
          for (let i = 0; i < data.length; i++) {
            const r = data[i]!;
            for (let c = 0; c < cols.length; c++) appendGenericValue(app, cols[c]!, r);
            app.endRow();
          }
        }
        app.flushSync();
      } catch (err) {
        // Clear any partially built row so closeSync() never attempts to flush invalid data.
        try {
          if (typeof (app as any).clear === "function") (app as any).clear();
        } catch {}
        throw err;
      } finally {
        try {
          app.closeSync();
        } catch {}
      }
      return;
    }
  }
  const columns = Object.keys(types);
  await connection.run(
    `INSERT INTO ${db}.${table} (${columns.join(",")}) ${jsonRows}${
      upsert
        ? ` ON CONFLICT(id) DO UPDATE SET ${columns
            .filter((c) => c !== "id")
            .map((c) => `${c}=excluded.${c}`)
            .join(",")}`
        : ""
    }`,
    [JSON.stringify(data), JSON.stringify([types])],
  );
}

export type InsertReceiptsOptions = {
  cache?: TeamIngestCache;
  /** Optional Appender schema cache when dedup/session hot caches are bypassed (e.g. multi-batch migration capture). */
  tablePlans?: Map<string, AppenderTablePlan>;
  /** Table/view for historical payment origin lookups (defaults to `${db}.sessions`; Phase 2 uses `${db}.tiered.sessions`). */
  sessionsOriginSource?: string;
  /** Table/view for legacy attribution & cold-overlapping dedup fallback (defaults to `${db}.events`; Phase 2 uses `${db}.tiered.events`). */
  eventsOriginSource?: string;
  /** Latest timestamp archived into cold Parquet events (prevents cache from skipping cold-window dedup). */
  maxColdEventTs?: number;
  /** Latest timestamp archived into cold Parquet sessions (prevents origin cache from skipping cold sessions). */
  maxColdSessionTs?: number;
};

export type CommittedSiteFact = {
  siteId: string;
  name: string;
  receivedAt: number;
  hasRevenue: boolean;
};

export type TouchedSiteRange = { minTs: number; maxTs: number };
export type InsertReceiptsResult = {
  written: number;
  committedFacts: CommittedSiteFact[];
  rollupDelta?: RollupIngestDelta;
  /** Full prior/new timestamp envelope per site covering inserted events, dirty/long sessions, merges, attribution edits, and webhook attachments. */
  touchedSiteRanges?: Map<string, TouchedSiteRange>;
  /** Call ONLY after DuckDB COMMIT succeeds to publish new receipts and sessions into hot caches. */
  commitCache: () => void;
};

/** The caller holds the owner transaction. Backwards-compatible wrapper returning written row count. */
export async function insertReceipts(
  connection: DuckDBConnection,
  db: string,
  input: Receipt[],
  mutations?: NativeMutation[],
  options?: InsertReceiptsOptions,
): Promise<number> {
  const res = await insertReceiptsWithCache(connection, db, input, mutations, options);
  res.commitCache();
  return res.written;
}

/**
 * The caller holds the owner transaction.
 * Uses DuckDBAppender vectorized writes, tiered O(1) receipt dedup & active session caches,
 * and batched origin/repair SQL (zero N+1 queries). Call `commitCache()` ONLY after COMMIT.
 */
export async function insertReceiptsWithCache(
  connection: DuckDBConnection,
  db: string,
  input: Receipt[],
  mutations?: NativeMutation[],
  options?: InsertReceiptsOptions,
): Promise<InsertReceiptsResult> {
  if (!input.length) return { written: 0, committedFacts: [], commitCache: () => {} };
  const cache = options?.cache;
  const tablePlans = options?.tablePlans ?? cache?.tablePlans;
  const sessionsOriginTable = options?.sessionsOriginSource ?? `${db}.sessions`;
  const eventsOriginTable = options?.eventsOriginSource ?? `${db}.events`;
  const maxColdEventTs = options?.maxColdEventTs ?? -Infinity;
  const maxColdSessionTs = options?.maxColdSessionTs ?? -Infinity;
  const rows = async (sql: string, values: DuckDBValue[] = []) =>
    (await connection.runAndReadAll(sql, values)).getRowObjectsJson() as Row[];

  // 1. In-batch deduplication + tiered hot dedup filter (O(1) fast path, exact DuckDB verification on hits/cold window).
  const seenInBatch = new Set<string>();
  const uniqueInput: Receipt[] = [];
  let minInputTs = Infinity;
  let maxInputTs = -Infinity;
  for (let i = 0; i < input.length; i++) {
    const e = input[i]!;
    if (seenInBatch.has(e.id)) continue;
    seenInBatch.add(e.id);
    uniqueInput.push(e);
    if (e.receivedAt < minInputTs) minInputTs = e.receivedAt;
    if (e.receivedAt > maxInputTs) maxInputTs = e.receivedAt;
  }

  let events: Receipt[];
  if (cache?.dedup) {
    await cache.dedup.ensureHydrated(connection, db, minInputTs, receiptWindow, maxColdEventTs);
    const needDbVerify: Receipt[] = [];
    for (let i = 0; i < uniqueInput.length; i++) {
      const e = uniqueInput[i]!;
      if (!cache.dedup.isDefinitelyAbsent(e.id, e.receivedAt, receiptWindow)) {
        needDbVerify.push(e);
      }
    }
    if (!needDbVerify.length) {
      events = uniqueInput;
    } else {
      let verifyMin = needDbVerify[0]!.receivedAt;
      let verifyMax = verifyMin;
      const verifyIds: string[] = new Array(needDbVerify.length);
      for (let i = 0; i < needDbVerify.length; i++) {
        const e = needDbVerify[i]!;
        verifyIds[i] = e.id;
        if (e.receivedAt < verifyMin) verifyMin = e.receivedAt;
        if (e.receivedAt > verifyMax) verifyMax = e.receivedAt;
      }
      const inClause = inListSQL(verifyIds);
      const dedupTable = verifyMin - receiptWindow <= maxColdEventTs ? eventsOriginTable : `${db}.events`;
      const foundRows = await rows(
        `SELECT id, received_at FROM ${dedupTable} WHERE received_at>=? AND received_at<=? AND id IN ${inClause.sql}`,
        [BigInt(verifyMin - receiptWindow), BigInt(verifyMax + receiptWindow), ...inClause.args],
      );
      if (!foundRows.length) {
        events = uniqueInput;
      } else {
        const foundTimes = new Map<string, number[]>();
        for (let i = 0; i < foundRows.length; i++) {
          const r = foundRows[i]!;
          const id = String(r.id);
          const list = foundTimes.get(id);
          const ts = Number(r.received_at);
          if (list) list.push(ts);
          else foundTimes.set(id, [ts]);
        }
        events = uniqueInput.filter((e) => {
          const times = foundTimes.get(e.id);
          if (!times) return true;
          for (let i = 0; i < times.length; i++) {
            if (Math.abs(times[i]! - e.receivedAt) <= receiptWindow) return false;
          }
          return true;
        });
      }
    }
  } else {
    const ids = uniqueInput.map((e) => e.id);
    const inClause = inListSQL(ids);
    const foundRows = await rows(
      `SELECT id, received_at FROM ${db}.events WHERE received_at>=? AND received_at<=? AND id IN ${inClause.sql}`,
      [BigInt(minInputTs - receiptWindow), BigInt(maxInputTs + receiptWindow), ...inClause.args],
    );
    if (!foundRows.length) {
      events = uniqueInput;
    } else {
      const foundTimes = new Map<string, number[]>();
      for (let i = 0; i < foundRows.length; i++) {
        const r = foundRows[i]!;
        const id = String(r.id);
        const list = foundTimes.get(id);
        const ts = Number(r.received_at);
        if (list) list.push(ts);
        else foundTimes.set(id, [ts]);
      }
      events = uniqueInput.filter((e) => {
        const times = foundTimes.get(e.id);
        if (!times) return true;
        for (let i = 0; i < times.length; i++) {
          if (Math.abs(times[i]! - e.receivedAt) <= receiptWindow) return false;
        }
        return true;
      });
    }
  }
  if (!events.length) return { written: 0, committedFacts: [], commitCache: () => {} };

  // 2. Collect unique visitors, sites, exact (site, visitor) lookup keys, and time bounds in a single linear pass.
  const visitorSet = new Set<string>();
  const siteSet = new Set<string>();
  const pairKeys = new Set<string>();
  let minTime = events[0]!.receivedAt;
  let maxTime = minTime;
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    visitorSet.add(e.visitorId);
    visitorSet.add(e.previousVisitorId);
    pairKeys.add(visitorKey(e.siteId, e.visitorId));
    pairKeys.add(visitorKey(e.siteId, e.previousVisitorId));
    if (e.followingVisitorId) {
      visitorSet.add(e.followingVisitorId);
      pairKeys.add(visitorKey(e.siteId, e.followingVisitorId));
    }
    siteSet.add(e.siteId);
    if (e.receivedAt < minTime) minTime = e.receivedAt;
    if (e.receivedAt > maxTime) maxTime = e.receivedAt;
  }
  const visitors = [...visitorSet];
  const sites = [...siteSet];

  const resolveLegacyAttribution = async (legacy: Row[]) => {
    if (!legacy.length) return;
    let legacyMin = Number(legacy[0]!.started_at);
    let legacyMax = Number(legacy[0]!.last_at);
    const byId = new Map<string, Row>();
    for (let i = 0; i < legacy.length; i++) {
      const s = legacy[i]!;
      byId.set(s.id, s);
      const st = Number(s.started_at);
      const lt = Number(s.last_at);
      if (st < legacyMin) legacyMin = st;
      if (lt > legacyMax) legacyMax = lt;
    }
    const firsts = await rows(
      `SELECT session_id,${attributionColumns.join(",")} FROM ${db}.events
      WHERE received_at>=? AND received_at<=? AND session_id IN (SELECT unnest(from_json(?, '["VARCHAR"]')))
      QUALIFY row_number() OVER(PARTITION BY session_id ORDER BY received_at,sequence,id)=1`,
      [BigInt(legacyMin), BigInt(legacyMax), JSON.stringify([...byId.keys()])],
    );
    for (const first of firsts) {
      const target = byId.get(first.session_id);
      if (target) {
        target.attribution = Object.fromEntries(
          attributionKeys.map((key, i) => [key, first[attributionColumns[i]!] ?? null]),
        );
      }
    }
  };

  // 3. Active Session lookup: O(1) RAM hit when ActiveSessionCache covers the 30-min window, exact DB fallback otherwise.
  let candidates: Row[];
  let dbFallbackSessions: Row[] = [];
  if (cache?.sessions) {
    await cache.sessions.ensureHydrated(connection, db, minTime, SESSION_WINDOW_MS, resolveLegacyAttribution, maxColdSessionTs);
    if (cache.sessions.coversWindow(minTime, SESSION_WINDOW_MS)) {
      candidates = cache.sessions.getCandidatesForKeys(pairKeys);
    } else {
      cache.sessions.dbFallbacks++;
      const siteIn = inListSQL(sites);
      const visitorIn = inListSQL(visitors);
      candidates = await rows(
        `SELECT * FROM ${db}.sessions
          WHERE last_at>=? AND started_at<=?
            AND site_id IN ${siteIn.sql}
            AND latest_visitor_id IN ${visitorIn.sql}`,
        [
          BigInt(minTime - SESSION_WINDOW_MS),
          BigInt(maxTime + SESSION_WINDOW_MS),
          ...siteIn.args,
          ...visitorIn.args,
        ],
      );
      const legacy = candidates.filter((s) => !s.attribution);
      if (legacy.length) await resolveLegacyAttribution(legacy);
      dbFallbackSessions = candidates;
    }
  } else {
    const siteIn = inListSQL(sites);
    const visitorIn = inListSQL(visitors);
    candidates = await rows(
      `SELECT * FROM ${db}.sessions
        WHERE last_at>=? AND started_at<=?
          AND site_id IN ${siteIn.sql}
          AND latest_visitor_id IN ${visitorIn.sql}`,
      [
        BigInt(minTime - SESSION_WINDOW_MS),
        BigInt(maxTime + SESSION_WINDOW_MS),
        ...siteIn.args,
        ...visitorIn.args,
      ],
    );
    const legacy = candidates.filter((s) => !s.attribution);
    if (legacy.length) await resolveLegacyAttribution(legacy);
  }

  const lookup = new Map<string, Row[]>();
  function add(session: Row) {
    const k = visitorKey(session.site_id, session.latest_visitor_id);
    const group = lookup.get(k);
    if (group) group.push(session);
    else lookup.set(k, [session]);
  }
  const originalSessions = new Map<string, { startedAt: number; lastAt: number }>();
  for (let i = 0; i < candidates.length; i++) {
    const session = candidates[i]!;
    session.started_at = Number(session.started_at);
    session.last_at = Number(session.last_at);
    session.last_behavior_at = Number(session.last_behavior_at);
    session.pageviews = Number(session.pageviews);
    session.events = Number(session.events);
    originalSessions.set(session.id, { startedAt: session.started_at, lastAt: session.last_at });
    if (typeof session.attribution === "string") {
      session.attribution = JSON.parse(session.attribution);
    }
    add(session);
  }

  // 4. Batched payment webhook origin lookup (eliminates N+1 per-payment DuckDB queries).
  const origins = new Map<string, Row>();
  const originRequests: Array<{ event: Receipt; ids: string[] }> = [];
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    const ids = validOrigin(e.origin);
    if (!ids) continue;
    if (cache?.sessions) {
      const cached = cache.sessions.findOriginInCache(e.siteId, ids, e.origin!.at, SESSION_WINDOW_MS, originSkew, maxColdSessionTs);
      if (cached.definitive) {
        if (cached.session) origins.set(e.id, cached.session);
        continue;
      }
    }
    originRequests.push({ event: e, ids });
  }
  if (originRequests.length) {
    const origSiteSet = new Set<string>();
    const origVisitorSet = new Set<string>();
    let minOrigAt = Infinity;
    let maxOrigAt = -Infinity;
    for (let i = 0; i < originRequests.length; i++) {
      const req = originRequests[i]!;
      origSiteSet.add(req.event.siteId);
      for (const vid of req.ids) origVisitorSet.add(vid);
      const at = req.event.origin!.at;
      if (at < minOrigAt) minOrigAt = at;
      if (at > maxOrigAt) maxOrigAt = at;
    }
    const origSites = [...origSiteSet];
    const origVisitors = [...origVisitorSet];
    const origSiteIn = inListSQL(origSites);
    const origVisIn1 = inListSQL(origVisitors);
    const origVisIn2 = inListSQL(origVisitors);
    const foundOrigins = await rows(
      `SELECT id,site_id,visitor_id,latest_visitor_id,source,attribution,started_at,last_at FROM ${sessionsOriginTable}
        WHERE last_at>=? AND started_at<=?
          AND site_id IN ${origSiteIn.sql}
          AND (latest_visitor_id IN ${origVisIn1.sql} OR visitor_id IN ${origVisIn2.sql})`,
      [
        BigInt(minOrigAt - SESSION_WINDOW_MS),
        BigInt(maxOrigAt + originSkew),
        ...origSiteIn.args,
        ...origVisIn1.args,
        ...origVisIn2.args,
      ],
    );
    // Index candidate origin sessions by (site_id, visitor_id) & (site_id, latest_visitor_id) for O(1) matching.
    const originIndex = new Map<string, Row[]>();
    const indexOrigin = (k: string, row: Row) => {
      const list = originIndex.get(k);
      if (list) list.push(row);
      else originIndex.set(k, [row]);
    };
    for (let i = 0; i < foundOrigins.length; i++) {
      const f = foundOrigins[i]!;
      f.started_at = Number(f.started_at);
      f.last_at = Number(f.last_at);
      if (typeof f.attribution === "string") f.attribution = JSON.parse(f.attribution);
      indexOrigin(visitorKey(f.site_id, f.latest_visitor_id), f);
      if (f.visitor_id !== f.latest_visitor_id) {
        indexOrigin(visitorKey(f.site_id, f.visitor_id), f);
      }
    }
    const legacyOrigins = new Map<string, Row>();
    for (let i = 0; i < originRequests.length; i++) {
      const { event: e, ids } = originRequests[i]!;
      const at = e.origin!.at;
      let best: Row | undefined;
      for (const vid of ids) {
        const list = originIndex.get(visitorKey(e.siteId, vid));
        if (!list) continue;
        for (let j = 0; j < list.length; j++) {
          const s = list[j]!;
          if (
            s.last_at >= at - SESSION_WINDOW_MS &&
            s.started_at <= at + originSkew &&
            (!best || s.started_at > best.started_at)
          ) {
            best = s;
          }
        }
      }
      if (!best) continue;
      if (!best.attribution) legacyOrigins.set(best.id, best);
      origins.set(e.id, best);
    }
    if (legacyOrigins.size) {
      const legacyList = [...legacyOrigins.values()];
      let legMin = legacyList[0]!.started_at;
      let legMax = legacyList[0]!.last_at;
      const legSites = new Set<string>();
      for (const s of legacyList) {
        legSites.add(s.site_id);
        if (s.started_at < legMin) legMin = s.started_at;
        if (s.last_at > legMax) legMax = s.last_at;
      }
      const legSiteIn = inListSQL([...legSites]);
      const legIdIn = inListSQL([...legacyOrigins.keys()]);
      const firsts = await rows(
        `SELECT session_id,${attributionColumns.join(",")} FROM ${eventsOriginTable}
          WHERE site_id IN ${legSiteIn.sql}
            AND session_id IN ${legIdIn.sql}
            AND received_at>=? AND received_at<=? AND ${excludeNonTrafficSQL()}
          QUALIFY row_number() OVER(PARTITION BY session_id ORDER BY received_at,sequence,id)=1`,
        [...legSiteIn.args, ...legIdIn.args, BigInt(legMin), BigInt(legMax)],
      );
      for (const first of firsts) {
        const target = legacyOrigins.get(first.session_id);
        if (target) {
          target.attribution = Object.fromEntries(
            attributionKeys.map((k, i) => [k, first[attributionColumns[i]!] ?? null]),
          );
        }
      }
    }
  }

  // Sessions touched by this batch are newer than the stored rows, so they are preferred.
  const originOf = (e: Receipt): Row | undefined => {
    const ids = validOrigin(e.origin);
    if (!ids) return undefined;
    let best: Row | undefined;
    for (const id of ids)
      for (const s of lookup.get(visitorKey(e.siteId, id)) || [])
        if (s.last_at >= e.origin!.at - SESSION_WINDOW_MS && s.started_at <= e.origin!.at + originSkew && (!best || s.started_at > best.started_at)) best = s;
    return best ?? origins.get(e.id);
  };
  const repair = new Set<string>();
  const attributionChanged = new Set<string>();
  const mergedDeletedIds: string[] = [];
  const mergedDeletedRanges: Array<{ siteId: string; startedAt: number; lastAt: number }> = [];
  const attachedWebhookSessions = new Map<string, { siteId: string; startedAt: number; lastAt: number }>();
  let committedDeletedCount = 0;
  const dirty = new Map<string, Row>(),
    inserted: Row[] = [];
  for (let e of events) {
    const isDiagnostic = e.name === ERROR_EVENT_NAME || e.name === WEB_VITALS_EVENT_NAME;
    const m1 = lookup.get(visitorKey(e.siteId, e.visitorId));
    const m2 = e.followingVisitorId ? lookup.get(visitorKey(e.siteId, e.followingVisitorId)) : undefined;
    const m3 = e.previousVisitorId === e.visitorId ? undefined : lookup.get(visitorKey(e.siteId, e.previousVisitorId));
    const windowUpper = e.receivedAt + (e.name === "engagement" || isDiagnostic ? 0 : SESSION_WINDOW_MS);
    const windowLower = e.receivedAt - SESSION_WINDOW_MS;
    let overlapping: Row[];
    if (!m2 && !m3) {
      if (!m1 || !m1.length) {
        overlapping = [];
      } else if (m1.length === 1) {
        const s = m1[0]!;
        overlapping = s.last_at >= windowLower && s.started_at <= windowUpper ? [s] : [];
      } else {
        overlapping = m1
          .filter((s) => s.last_at >= windowLower && s.started_at <= windowUpper)
          .sort((a, b) => a.started_at - b.started_at);
      }
    } else {
      const seenMatch = new Set<Row>();
      overlapping = [];
      for (const list of [m1, m2, m3]) {
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const s = list[i]!;
          if (seenMatch.has(s)) continue;
          seenMatch.add(s);
          if (s.last_at >= windowLower && s.started_at <= windowUpper) overlapping.push(s);
        }
      }
      if (overlapping.length > 1) overlapping.sort((a, b) => a.started_at - b.started_at);
    }
    let session = overlapping[0];
    if (e.name === "engagement" && !session) continue;
    if (isDiagnostic) {
      // Diagnostic events (Web Vitals, JavaScript Error) attach to an active session when present
      // without opening phantom sessions, bridging sessions, or mutating traffic metrics.
      const active = overlapping.at(-1);
      const a = (active?.attribution ? { ...e, ...active.attribution } : e) as Receipt;
      inserted.push({
        id: e.id,
        site_id: e.siteId,
        received_at: e.receivedAt,
        sequence: e.sequence,
        visitor_id: e.visitorId,
        session_id: active?.id ?? "",
        name: e.name,
        hostname: e.hostname,
        pathname: e.pathname,
        props: e.props,
        interactive: false,
        referrer: a.referrer ?? "",
        source: active ? active.source : e.source,
        utm_source: a.utmSource ?? "",
        utm_medium: a.utmMedium ?? "",
        utm_campaign: a.utmCampaign ?? "",
        utm_content: a.utmContent ?? "",
        utm_term: a.utmTerm ?? "",
        browser: a.browser ?? "",
        os: a.os ?? "",
        device: a.device ?? "",
        country: a.country ?? "",
        scroll_depth: e.scrollDepth,
        engagement_time: e.engagementTime,
        revenue_amount: null,
        revenue_currency: null,
        region: a.region || "",
        city: a.city || "",
        latitude: a.latitude ?? null,
        longitude: a.longitude ?? null,
        region_code: a.regionCode || "",
        city_geoname_id: a.cityGeonameId ?? null,
        browser_version: a.browserVersion || "",
        os_version: a.osVersion || "",
      });
      continue;
    }
    const isPaymentWebhook = Boolean(
      e.paymentWebhook ||
      e.origin ||
      (e.source === UNATTRIBUTED_PAYMENT_SOURCE && e.pathname === "" && !e.interactive),
    );
    if (isPaymentWebhook) {
      // Payment webhooks inherit acquisition from the checkout-origin visit (or an overlapping
      // visit when the origin visit is no longer on record), never overwrite another visit's
      // acquisition, and never synthesize fake human sessions for late/unattributed payments.
      const originSession = e.origin ? originOf(e) : undefined;
      const attached = originSession
        ? overlapping.find((s) => s.id === originSession.id)
        : e.origin
          ? overlapping[0]
          : undefined;
      const inherit = originSession ?? attached;
      if (attached?.id) {
        attachedWebhookSessions.set(attached.id, { siteId: e.siteId, startedAt: attached.started_at, lastAt: attached.last_at });
      }
      const a = (inherit?.attribution ? { ...e, ...inherit.attribution } : e) as Receipt;
      inserted.push({
        id: e.id,
        site_id: e.siteId,
        received_at: e.receivedAt,
        sequence: e.sequence,
        visitor_id: e.visitorId,
        session_id: attached?.id ?? "",
        name: e.name,
        hostname: e.hostname,
        pathname: e.pathname,
        props: e.props,
        interactive: false,
        referrer: a.referrer ?? "",
        source: inherit ? inherit.source : e.source,
        utm_source: a.utmSource ?? "",
        utm_medium: a.utmMedium ?? "",
        utm_campaign: a.utmCampaign ?? "",
        utm_content: a.utmContent ?? "",
        utm_term: a.utmTerm ?? "",
        browser: a.browser ?? "",
        os: a.os ?? "",
        device: a.device ?? "",
        country: a.country ?? "",
        scroll_depth: e.scrollDepth,
        engagement_time: e.engagementTime,
        revenue_amount: e.revenue?.amount ?? null,
        revenue_currency: e.revenue?.currency ?? null,
        region: a.region || "",
        city: a.city || "",
        latitude: a.latitude ?? null,
        longitude: a.longitude ?? null,
        region_code: a.regionCode || "",
        city_geoname_id: a.cityGeonameId ?? null,
        browser_version: a.browserVersion || "",
        os_version: a.osVersion || "",
      });
      continue;
    }
    // A bounded delayed event can bridge two previously separate sessions. Merge
    // only identities already matched above, within the same owner transaction.
    for (const other of overlapping.slice(1)) {
      repair.add(session!.id);
      attributionChanged.add(session!.id);
      mergedDeletedIds.push(other.id);
      const otherOrig = originalSessions.get(other.id);
      mergedDeletedRanges.push({
        siteId: String(other.site_id),
        startedAt: Math.min(other.started_at, otherOrig?.startedAt ?? other.started_at),
        lastAt: Math.max(other.last_at, otherOrig?.lastAt ?? other.last_at),
      });
      if (otherOrig) {
        committedDeletedCount++;
        mutations?.push({ kind: "merge-session", into: session!.id, from: other.id, site: e.siteId });
        await connection.run(
          `UPDATE ${db}.events SET session_id=? WHERE session_id=? AND site_id=? AND received_at>=? AND received_at<=?`,
          [session!.id, other.id, e.siteId, BigInt(otherOrig.startedAt - SESSION_WINDOW_MS), BigInt(otherOrig.lastAt + SESSION_WINDOW_MS)],
        );
        await connection.run(
          `DELETE FROM ${db}.sessions WHERE id=? AND site_id=? AND last_at=?`,
          [other.id, e.siteId, BigInt(otherOrig.lastAt)],
        );
        originalSessions.delete(other.id);
      }
      for (const row of inserted) if (row.session_id === other.id) row.session_id = session!.id;
      dirty.delete(other.id);
      repair.delete(other.id);
      attributionChanged.delete(other.id);
      const otherKey = visitorKey(other.site_id, other.latest_visitor_id);
      const otherGroup = lookup.get(otherKey);
      if (otherGroup) {
        const filtered = otherGroup.filter((s) => s !== other);
        if (filtered.length) lookup.set(otherKey, filtered);
        else lookup.delete(otherKey);
      }
      if (other.last_behavior_at > session!.last_behavior_at && session!.latest_visitor_id !== other.latest_visitor_id) {
        const oldKey = visitorKey(session!.site_id, session!.latest_visitor_id);
        lookup.set(oldKey, (lookup.get(oldKey) || []).filter(s => s !== session));
        session!.latest_visitor_id = other.latest_visitor_id;
        add(session!);
      }
      session!.last_at = Math.max(session!.last_at, other.last_at);
      session!.last_behavior_at = Math.max(session!.last_behavior_at, other.last_behavior_at);
      session!.pageviews += other.pageviews;
      session!.events += other.events;
      session!.is_bounce &&= other.is_bounce && session!.pageviews < 2;
    }
    const earlier = session && e.name !== "engagement" && e.receivedAt < session.started_at;
    if (earlier) attributionChanged.add(session!.id);
    if (session && e.name !== "engagement" && (earlier || e.receivedAt < session.last_at)) repair.add(session.id);
    const attribution =
      (!earlier && session?.attribution) ||
      Object.fromEntries(attributionKeys.map((k) => [k, e[k] ?? null]));
    if (earlier) {
      session!.started_at = e.receivedAt;
      session!.visitor_id = e.visitorId;
      session!.source = e.source;
    }
    const a = { ...e, ...attribution } as Receipt,
      pageview = e.name === "pageview";
    if (!session) {
      session = {
        id: crypto.randomUUID(),
        site_id: e.siteId,
        visitor_id: e.visitorId,
        latest_visitor_id: e.visitorId,
        started_at: e.receivedAt,
        last_at: e.receivedAt,
        last_behavior_at: e.receivedAt,
        pageviews: pageview ? 1 : 0,
        events: 1,
        is_bounce: pageview || !e.interactive,
        entry_page: pageview ? e.pathname : "",
        exit_page: pageview ? e.pathname : "",
        source: e.source,
        attribution,
      };
      add(session);
    } else {
      session.attribution = attribution;
      session.last_at = Math.max(session.last_at, e.receivedAt);
      if (e.name !== "engagement") {
        if (e.receivedAt >= session.last_behavior_at && session.latest_visitor_id !== e.visitorId) {
          const oldKey = visitorKey(session.site_id, session.latest_visitor_id);
          lookup.set(
            oldKey,
            (lookup.get(oldKey) || []).filter((s) => s !== session),
          );
          session.latest_visitor_id = e.visitorId;
          add(session);
        }
        session.last_behavior_at = Math.max(
          session.last_behavior_at,
          e.receivedAt,
        );
        session.pageviews += pageview ? 1 : 0;
        session.events++;
        session.is_bounce &&= !(
          session.pageviews >= 2 ||
          (e.interactive && !pageview)
        );
        if (pageview) {
          if (!session.entry_page) session.entry_page = e.pathname;
          session.exit_page = e.pathname;
        }
      }
    }
    dirty.set(session.id, session);
    inserted.push({
      id: e.id,
      site_id: e.siteId,
      received_at: e.receivedAt,
      sequence: e.sequence,
      visitor_id: e.visitorId,
      session_id: session.id,
      name: e.name,
      hostname: e.hostname,
      pathname: e.pathname,
      props: e.props,
      interactive: e.interactive,
      referrer: a.referrer,
      source: session.source,
      utm_source: a.utmSource,
      utm_medium: a.utmMedium,
      utm_campaign: a.utmCampaign,
      utm_content: a.utmContent,
      utm_term: a.utmTerm,
      browser: a.browser,
      os: a.os,
      device: a.device,
      country: a.country,
      scroll_depth: e.scrollDepth,
      engagement_time: e.engagementTime,
      revenue_amount: e.revenue?.amount ?? null,
      revenue_currency: e.revenue?.currency ?? null,
      region: a.region || "",
      city: a.city || "",
      latitude: a.latitude ?? null,
      longitude: a.longitude ?? null,
      region_code: a.regionCode || "",
      city_geoname_id: a.cityGeonameId ?? null,
      browser_version: a.browserVersion || "",
      os_version: a.osVersion || "",
    });
  }
  await writeNativeRows(connection, db, "events", eventTypes, inserted, false, tablePlans);
  if (inserted.length && mutations) {
    // Chunk native migration mutations to <=128 rows for full wire-protocol compatibility with older receivers.
    for (let off = 0; off < inserted.length; off += 128) {
      mutations.push({ kind: "events", rows: inserted.slice(off, off + 128) });
    }
  }
  // Reconcile only affected late sessions. Ordinary in-order batches keep the
  // bulk fast path; multiple late sessions in a coalesced batch are reconciled in ONE batched SQL query.
  const repairList = [...repair].map((id) => dirty.get(id)).filter((s): s is Row => Boolean(s));
  if (repairList.length === 1) {
    const session = repairList[0]!;
    const id = session.id;
    const orig = originalSessions.get(id);
    const minStartedAt = BigInt(Math.min(session.started_at, orig?.startedAt ?? session.started_at));
    const maxLastAt = BigInt(Math.max(session.last_at, orig?.lastAt ?? session.last_at));
    const pages = await rows(
      `SELECT first(pathname ORDER BY received_at,sequence,id) AS entry_page,last(pathname ORDER BY received_at,sequence,id) AS exit_page FROM ${db}.events WHERE session_id=? AND site_id=? AND name='pageview' AND received_at>=? AND received_at<=?`,
      [id, session.site_id, minStartedAt, maxLastAt],
    );
    session.entry_page = pages[0]?.entry_page || "";
    session.exit_page = pages[0]?.exit_page || "";
    if (attributionChanged.has(id)) {
      const first = (await rows(
        `SELECT visitor_id,source,${attributionColumns.join(",")} FROM ${db}.events WHERE session_id=? AND site_id=? AND ${excludeNonTrafficSQL()} AND received_at>=? AND received_at<=? ORDER BY received_at,sequence,id LIMIT 1`,
        [id, session.site_id, minStartedAt, maxLastAt],
      ))[0];
      if (first) {
        session.visitor_id = first.visitor_id;
        session.source = first.source;
        session.attribution = Object.fromEntries(attributionKeys.map((k, i) => [k, first[attributionColumns[i]!] ?? null]));
        mutations?.push({ kind: "attribution", session: id, source: first.source, values: attributionColumns.map(c => first[c] ?? null) });
        await connection.run(
          `UPDATE ${db}.events SET source=?,acquisition_channel=?,${attributionColumns.map(c => `${c}=?`).join(",")} WHERE session_id=? AND site_id=? AND received_at>=? AND received_at<=?`,
          [first.source, classifyAcquisitionChannel(first.utm_medium, first.source), ...attributionColumns.map(c => first[c] ?? null), id, session.site_id, minStartedAt - BigInt(SESSION_WINDOW_MS), maxLastAt + BigInt(SESSION_WINDOW_MS)],
        );
      }
    }
  } else if (repairList.length > 1) {
    let globalMinStart = Infinity;
    let globalMaxLast = -Infinity;
    const repairIds: string[] = [];
    const repairSites = new Set<string>();
    const repairById = new Map<string, Row>();
    for (const session of repairList) {
      const orig = originalSessions.get(session.id);
      const sMin = Math.min(session.started_at, orig?.startedAt ?? session.started_at);
      const sMax = Math.max(session.last_at, orig?.lastAt ?? session.last_at);
      if (sMin < globalMinStart) globalMinStart = sMin;
      if (sMax > globalMaxLast) globalMaxLast = sMax;
      repairIds.push(session.id);
      repairSites.add(session.site_id);
      repairById.set(session.id, session);
    }
    const idIn = inListSQL(repairIds);
    const siteIn = inListSQL([...repairSites]);
    const pageRows = await rows(
      `SELECT session_id, site_id, first(pathname ORDER BY received_at,sequence,id) AS entry_page, last(pathname ORDER BY received_at,sequence,id) AS exit_page
       FROM ${db}.events
       WHERE received_at>=? AND received_at<=? AND name='pageview' AND site_id IN ${siteIn.sql} AND session_id IN ${idIn.sql}
       GROUP BY session_id, site_id`,
      [BigInt(globalMinStart), BigInt(globalMaxLast), ...siteIn.args, ...idIn.args],
    );
    const pageMap = new Map<string, Row>();
    for (const p of pageRows) pageMap.set(`${p.site_id}\0${p.session_id}`, p);
    for (const session of repairList) {
      const found = pageMap.get(`${session.site_id}\0${session.id}`);
      session.entry_page = found?.entry_page || "";
      session.exit_page = found?.exit_page || "";
    }
    const attrSessions = repairList.filter((s) => attributionChanged.has(s.id));
    if (attrSessions.length) {
      const bounds = attrSessions.map((session) => {
        const orig = originalSessions.get(session.id);
        return {
          session_id: session.id,
          site_id: session.site_id,
          min_start: Math.min(session.started_at, orig?.startedAt ?? session.started_at),
          max_last: Math.max(session.last_at, orig?.lastAt ?? session.last_at),
        };
      });
      const firsts = await rows(
        `WITH bounds AS (
           SELECT unnest(from_json(?, '[{"session_id":"VARCHAR","site_id":"VARCHAR","min_start":"BIGINT","max_last":"BIGINT"}]')) AS b
         )
         SELECT e.session_id, e.site_id, e.visitor_id, e.source, ${attributionColumns.map((c) => `e.${c}`).join(",")}
         FROM ${db}.events e
         JOIN bounds ON e.session_id = bounds.b.session_id AND e.site_id = bounds.b.site_id
         WHERE e.received_at>=? AND e.received_at<=?
           AND e.received_at>=bounds.b.min_start AND e.received_at<=bounds.b.max_last
           AND ${excludeNonTrafficSQL("e")}
         QUALIFY row_number() OVER(PARTITION BY e.session_id, e.site_id ORDER BY e.received_at,e.sequence,e.id)=1`,
        [JSON.stringify(bounds), BigInt(globalMinStart), BigInt(globalMaxLast)],
      );
      for (const first of firsts) {
        const session = repairById.get(first.session_id);
        if (!session || session.site_id !== first.site_id) continue;
        const orig = originalSessions.get(session.id);
        const minStartedAt = BigInt(Math.min(session.started_at, orig?.startedAt ?? session.started_at));
        const maxLastAt = BigInt(Math.max(session.last_at, orig?.lastAt ?? session.last_at));
        session.visitor_id = first.visitor_id;
        session.source = first.source;
        session.attribution = Object.fromEntries(attributionKeys.map((k, i) => [k, first[attributionColumns[i]!] ?? null]));
        mutations?.push({ kind: "attribution", session: session.id, source: first.source, values: attributionColumns.map(c => first[c] ?? null) });
        await connection.run(
          `UPDATE ${db}.events SET source=?,acquisition_channel=?,${attributionColumns.map(c => `${c}=?`).join(",")} WHERE session_id=? AND site_id=? AND received_at>=? AND received_at<=?`,
          [first.source, classifyAcquisitionChannel(first.utm_medium, first.source), ...attributionColumns.map(c => first[c] ?? null), session.id, session.site_id, minStartedAt - BigInt(SESSION_WINDOW_MS), maxLastAt + BigInt(SESSION_WINDOW_MS)],
        );
      }
    }
  }
  // Index-free transactional upsert: delete ONLY pre-existing dirty session rows using tight
  // pre-update [minOriginalLastAt, maxOriginalLastAt] bounds so zone maps prune history on both ends.
  const existingDirtyIds: string[] = [];
  let minOriginalLastAt = Infinity;
  let maxOriginalLastAt = -Infinity;
  let minOriginalStartedAt = Infinity;
  for (const id of dirty.keys()) {
    const orig = originalSessions.get(id);
    if (!orig) continue;
    existingDirtyIds.push(id);
    if (orig.lastAt < minOriginalLastAt) minOriginalLastAt = orig.lastAt;
    if (orig.lastAt > maxOriginalLastAt) maxOriginalLastAt = orig.lastAt;
    if (orig.startedAt < minOriginalStartedAt) minOriginalStartedAt = orig.startedAt;
  }
  if (existingDirtyIds.length) {
    const delIn = inListSQL(existingDirtyIds);
    await connection.run(
      `DELETE FROM ${db}.sessions WHERE last_at>=? AND last_at<=? AND id IN ${delIn.sql}`,
      [BigInt(minOriginalLastAt), BigInt(maxOriginalLastAt), ...delIn.args],
    );
  }
  const dirtyRows = [...dirty.values()];
  await writeNativeRows(
    connection,
    db,
    "sessions",
    sessionTypes,
    dirtyRows,
    false,
    tablePlans,
  );
  if (dirtyRows.length && mutations) {
    const projected = dirtyRows.map(row => Object.fromEntries(Object.keys(sessionTypes).map(key => [key, row[key]])));
    for (let off = 0; off < projected.length; off += 128) {
      mutations.push({ kind: "sessions", rows: projected.slice(off, off + 128) });
    }
  }
  const committedFacts: CommittedSiteFact[] = inserted.map((row) => ({
    siteId: String(row.site_id),
    name: String(row.name),
    receivedAt: Number(row.received_at),
    hasRevenue: row.revenue_amount != null || row.revenue_reporting_amount != null,
  }));
  let minSessionTs = minTime;
  let maxSessionTs = maxTime;
  let maxBatchLastAt = 0;
  for (let i = 0; i < dirtyRows.length; i++) {
    const s = dirtyRows[i]!;
    const orig = originalSessions.get(s.id);
    if (s.started_at < minSessionTs) minSessionTs = s.started_at;
    if (orig && orig.startedAt < minSessionTs) minSessionTs = orig.startedAt;
    if (s.last_at > maxSessionTs) maxSessionTs = s.last_at;
    if (orig && orig.lastAt > maxSessionTs) maxSessionTs = orig.lastAt;
    if (s.last_at > maxBatchLastAt) maxBatchLastAt = s.last_at;
  }
  const dirtyIdSet = new Set<string>(dirty.keys());
  const existingRollupIds = [...existingDirtyIds];
  let minRemoveLastAt = minOriginalLastAt;
  let maxRemoveLastAt = maxOriginalLastAt;
  let minRemoveStartedAt = minOriginalStartedAt;
  for (const [sid, bounds] of attachedWebhookSessions.entries()) {
    dirtyIdSet.add(sid);
    existingRollupIds.push(sid);
    if (bounds.startedAt < minSessionTs) minSessionTs = bounds.startedAt;
    if (bounds.lastAt > maxSessionTs) maxSessionTs = bounds.lastAt;
    if (bounds.lastAt < minRemoveLastAt) minRemoveLastAt = bounds.lastAt;
    if (bounds.lastAt > maxRemoveLastAt) maxRemoveLastAt = bounds.lastAt;
    if (bounds.startedAt < minRemoveStartedAt) minRemoveStartedAt = bounds.startedAt;
  }
  if (mergedDeletedIds.length) {
    // Merged sessions come from within the batch's active window [minSessionTs, maxSessionTs].
    if (minSessionTs < minRemoveLastAt) minRemoveLastAt = minSessionTs;
    if (maxSessionTs > maxRemoveLastAt) maxRemoveLastAt = maxSessionTs;
    if (minSessionTs < minRemoveStartedAt) minRemoveStartedAt = minSessionTs;
  }
  const hasSessionlessInBatch = inserted.some(
    (row) => row.session_id === "" && !NON_TRAFFIC_SET.has(String(row.name)),
  );
  let maxInsertedTs = 0;
  for (let i = 0; i < inserted.length; i++) {
    const ts = Number(inserted[i]!.received_at);
    if (ts > maxInsertedTs) maxInsertedTs = ts;
  }
  const rollupDelta: RollupIngestDelta = {
    dirtyIds: [...dirtyIdSet],
    deletedIds: mergedDeletedIds,
    existingDirtyIds: existingRollupIds,
    minRemoveLastAt,
    maxRemoveLastAt,
    minRemoveStartedAt,
    minSessionTs,
    maxSessionTs,
    newSessionsDelta: dirty.size - existingDirtyIds.length - committedDeletedCount,
    maxBatchLastAt,
    insertedEventsCount: inserted.length,
    maxEventTs: maxInsertedTs,
    hasSessionlessInBatch,
  };
  const touchedSiteRanges = new Map<string, TouchedSiteRange>();
  const touchRange = (siteId: string, minTs: number, maxTs: number) => {
    const existing = touchedSiteRanges.get(siteId);
    if (!existing) {
      touchedSiteRanges.set(siteId, { minTs, maxTs });
    } else {
      if (minTs < existing.minTs) existing.minTs = minTs;
      if (maxTs > existing.maxTs) existing.maxTs = maxTs;
    }
  };
  for (let i = 0; i < committedFacts.length; i++) {
    const fact = committedFacts[i]!;
    touchRange(fact.siteId, fact.receivedAt, fact.receivedAt);
  }
  for (let i = 0; i < dirtyRows.length; i++) {
    const s = dirtyRows[i]!;
    const orig = originalSessions.get(s.id);
    const sMin = Math.min(s.started_at, orig?.startedAt ?? s.started_at);
    const sMax = Math.max(s.last_at, orig?.lastAt ?? s.last_at);
    touchRange(String(s.site_id), sMin, sMax);
  }
  for (let i = 0; i < mergedDeletedRanges.length; i++) {
    const m = mergedDeletedRanges[i]!;
    touchRange(m.siteId, m.startedAt, m.lastAt);
  }
  for (const bounds of attachedWebhookSessions.values()) {
    touchRange(bounds.siteId, bounds.startedAt, bounds.lastAt);
  }
  return {
    written: inserted.length,
    committedFacts,
    rollupDelta,
    touchedSiteRanges,
    commitCache: () => {
      if (!cache) return;
      cache.dedup.recordCommitted(inserted as Array<{ id: string; received_at: number }>);
      if (dbFallbackSessions.length) cache.sessions.seedFromDb(dbFallbackSessions, SESSION_WINDOW_MS);
      cache.sessions.applyCommitted(dirtyRows, mergedDeletedIds, maxTime, SESSION_WINDOW_MS);
    },
  };
}
