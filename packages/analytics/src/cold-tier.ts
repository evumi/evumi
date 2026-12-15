import type { DuckDBConnection, DuckDBValue } from "@duckdb/node-api";
import { schemas } from "@evumi/imports";
import { HttpError } from "@evumi/shared";
import { SESSION_WINDOW_MS } from "./report-sql";
import { S3Client } from "bun";
import { mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { isAbsolute, join, posix, resolve } from "node:path";
import { checkpointCatalog } from "./checkpoint";
import type { StorageOptions } from "./storage";

type Row = Record<string, any>;

const MS_PER_DAY = 86_400_000;
const PARQUET_ROW_GROUP_SIZE = 122_880;
const PARQUET_ZSTD_LEVEL = 3;

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Tables mirrored as passthrough views into `${db}.tiered` so all report SQL works transparently. */
const PASSTHROUGH_TABLES = [
  "import_manifests",
  "import_files",
  "import_chunks",
  "source_coverage",
  "import_native_precedence",
  "ce_manifests",
  "ce_files",
  "ce_chunks",
  "ce_records",
  "bot_events",
  "bot_event_detectors",
  "bot_event_crawls",
  ...Object.keys(schemas),
] as const;

export type ColdPartitionInfo = {
  path: string;
  minTs: number;
  maxTs: number;
  sites: ReadonlySet<string> | null;
  excludedSites: readonly string[];
  groupKey: string;
  coldColSelect: string;
  uniformSchema: boolean;
};

export type ColdTierMeta = {
  hasColdEvents: boolean;
  hasColdSessions: boolean;
  maxColdEventTs: number;
  maxColdSessionTs: number;
  pendingCompactions: number;
  hotEventSelect?: string;
  hotSessionSelect?: string;
  eventPartitions?: readonly ColdPartitionInfo[];
  sessionPartitions?: readonly ColdPartitionInfo[];
};

export type ColdArchiveResult = {
  archivedDays: string[];
  archivedEvents: number;
  archivedSessions: number;
  coldBytesWritten: number;
};

export type ColdPruneResult = {
  droppedPartitions: number;
  rewrittenPartitions: number;
  removedEvents: number;
  removedSessions: number;
};

export type ColdDeleteResult = {
  droppedPartitions: number;
  tombstonedPartitions: number;
  skippedPartitions: number;
  removedEvents: number;
  removedSessions: number;
};

export type ColdTierStats = {
  partitions: number;
  eventPartitions: number;
  sessionPartitions: number;
  coldEvents: number;
  coldSessions: number;
  coldBytes: number;
  hotEvents: number;
  hotSessions: number;
  pendingCompactions: number;
};

const EMPTY_META: ColdTierMeta = {
  hasColdEvents: false,
  hasColdSessions: false,
  maxColdEventTs: -Infinity,
  maxColdSessionTs: -Infinity,
  pendingCompactions: 0,
};

async function queryRows(
  connection: DuckDBConnection,
  sql: string,
  values: DuckDBValue[] = [],
): Promise<Row[]> {
  return (await connection.runAndReadAll(sql, values)).getRowObjectsJson() as Row[];
}

function isUri(filePath: string): boolean {
  return /^[a-z0-9+.-]+:\/\//i.test(filePath);
}

/** Resolves a persisted `cold_partitions.path` (relative local path, legacy absolute path, or `s3://` URI). */
export function resolveColdPath(dataDir: string, storedPath: string): string {
  if (isUri(storedPath) || isAbsolute(storedPath)) return storedPath;
  return resolve(dataDir, storedPath);
}

function createColdS3Client(storage: StorageOptions): S3Client | null {
  if (storage.backend !== "s3" || !storage.bucket || !storage.accessKeyId || !storage.secretAccessKey) {
    return null;
  }
  return new S3Client({
    bucket: storage.bucket,
    accessKeyId: storage.accessKeyId,
    secretAccessKey: storage.secretAccessKey,
    region: storage.region || "auto",
    ...(storage.endpoint
      ? { endpoint: `${storage.useSsl !== false ? "https" : "http"}://${storage.endpoint}` }
      : {}),
  });
}

function s3KeyFromUri(uri: string, expectedBucket?: string): string | null {
  const m = /^s3:\/\/([^/]+)\/(.+)$/.exec(uri);
  if (!m) return null;
  if (expectedBucket && m[1] !== expectedBucket) return null;
  return m[2]!;
}

async function statColdFileBytes(
  dataDir: string,
  storage: StorageOptions,
  storedPath: string,
): Promise<number> {
  if (isUri(storedPath)) {
    const client = createColdS3Client(storage);
    const key = client ? s3KeyFromUri(storedPath, storage.bucket) : null;
    if (!client || !key) return 0;
    try {
      const info = await client.stat(key);
      return Number(info.size ?? 0);
    } catch {
      return 0;
    }
  }
  try {
    return statSync(resolveColdPath(dataDir, storedPath)).size;
  } catch {
    return 0;
  }
}

async function removeColdFile(
  dataDir: string,
  storage: StorageOptions,
  storedPath: string,
): Promise<void> {
  if (isUri(storedPath)) {
    const client = createColdS3Client(storage);
    const key = client ? s3KeyFromUri(storedPath, storage.bucket) : null;
    if (client && key) {
      try {
        await client.delete(key);
      } catch (err) {
        console.warn(`Failed to delete cold S3 object ${storedPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return;
  }
  try {
    unlinkSync(resolveColdPath(dataDir, storedPath));
  } catch {}
}

export async function hasColdPartitionsTable(
  connection: DuckDBConnection,
  db: string,
): Promise<boolean> {
  const rows = await queryRows(
    connection,
    `SELECT 1 FROM duckdb_tables() WHERE database_name=? AND schema_name='main' AND table_name='cold_partitions' LIMIT 1`,
    [db],
  );
  return rows.length > 0;
}

export async function ensureColdPartitionsTable(
  connection: DuckDBConnection,
  db: string,
): Promise<void> {
  await connection.run(`
    CREATE TABLE IF NOT EXISTS ${db}.cold_partitions (
      id VARCHAR PRIMARY KEY,
      table_name VARCHAR NOT NULL,
      day_utc VARCHAR NOT NULL,
      day_start BIGINT NOT NULL,
      day_end BIGINT NOT NULL,
      min_ts BIGINT NOT NULL,
      max_ts BIGINT NOT NULL,
      min_site_id VARCHAR NOT NULL,
      max_site_id VARCHAR NOT NULL,
      sites_json VARCHAR NOT NULL,
      excluded_sites_json VARCHAR NOT NULL DEFAULT '[]',
      row_count BIGINT NOT NULL,
      file_bytes BIGINT NOT NULL,
      path VARCHAR NOT NULL,
      created_at BIGINT NOT NULL
    );
  `);
}

function coldPartitionTarget(
  dataDir: string,
  storage: StorageOptions,
  db: string,
  tableName: "events" | "sessions",
  dayUtc: string,
  partId: string,
): { tmpPath: string; finalPath: string; storedPath: string; isLocal: boolean } {
  if (storage.backend === "object-local") {
    throw new HttpError(409, "Cold Parquet tiering is not supported on object-local storage");
  }
  if (storage.backend === "s3") {
    if (!storage.bucket || !storage.accessKeyId || !storage.secretAccessKey) {
      throw new HttpError(409, "S3 cold Parquet tiering requires bucket and scoped credentials");
    }
    const prefix = storage.prefix || "evumi";
    const finalPath = `s3://${storage.bucket}/${prefix}/cold/${db}/${tableName}/day=${dayUtc}/part-${partId}.parquet`;
    // S3 objects are written directly to unique immutable keys (S3 PUT is atomic).
    return { tmpPath: finalPath, finalPath, storedPath: finalPath, isLocal: false };
  }
  const relDir = posix.join("cold", db, tableName, `day=${dayUtc}`);
  const absDir = resolve(dataDir, relDir);
  mkdirSync(absDir, { recursive: true });
  return {
    tmpPath: join(absDir, `.part-${partId}.tmp.parquet`),
    finalPath: join(absDir, `part-${partId}.parquet`),
    // Persist relative path so relocating/restoring `dataDir` does not break cold reads.
    storedPath: posix.join(relDir, `part-${partId}.parquet`),
    isLocal: true,
  };
}

type TableColumnInfo = {
  name: string;
  dataType: string;
  columnDefault: string | null;
};

async function tableColumnInfos(
  connection: DuckDBConnection,
  db: string,
  tableName: string,
): Promise<TableColumnInfo[]> {
  const cols = await queryRows(
    connection,
    `SELECT column_name, data_type, column_default FROM duckdb_columns()
     WHERE database_name=? AND schema_name='main' AND table_name=?
     ORDER BY column_index`,
    [db, tableName],
  );
  return cols.map((c) => ({
    name: String(c.column_name),
    dataType: String(c.data_type),
    columnDefault: c.column_default === null || c.column_default === undefined ? null : String(c.column_default),
  }));
}

function sqlIdList(ids: readonly string[]): string {
  if (ids.length <= 64) return `(${ids.map(quote).join(",")})`;
  return `(SELECT unnest(from_json(${quote(JSON.stringify(ids))}, '["VARCHAR"]')))`;
}

/**
 * Rebuilds `${db}.tiered` views (`events`, `sessions`, plus passthrough metadata tables)
 * so every report SQL query reads Hot `.duckdb` + Cold Zstd Parquet seamlessly.
 * Schema-evolution safe: columns added to hot tables after a Parquet file was archived are
 * projected with their column default / typed NULL instead of failing with Binder Error.
 */
export async function rebuildTieredViews(
  connection: DuckDBConnection,
  db: string,
  dataDir: string,
): Promise<ColdTierMeta> {
  if (!(await hasColdPartitionsTable(connection, db))) {
    return { ...EMPTY_META };
  }
  const partitions = await queryRows(
    connection,
    `SELECT id, table_name, min_ts, max_ts, path, sites_json, excluded_sites_json FROM ${db}.cold_partitions ORDER BY day_start, id`,
  );
  const eventParts = partitions.filter((p) => p.table_name === "events");
  const sessionParts = partitions.filter((p) => p.table_name === "sessions");
  const pendingCompactions = partitions.filter((p) => {
    try {
      return (JSON.parse(String(p.excluded_sites_json || "[]")) as string[]).length > 0;
    } catch {
      return false;
    }
  }).length;

  const hasColdEvents = eventParts.length > 0;
  const hasColdSessions = sessionParts.length > 0;
  const maxColdEventTs = eventParts.reduce((m, p) => Math.max(m, Number(p.max_ts)), -Infinity);
  const maxColdSessionTs = sessionParts.reduce((m, p) => Math.max(m, Number(p.max_ts)), -Infinity);

  if (!hasColdEvents && !hasColdSessions) {
    await connection.run(`DROP SCHEMA IF EXISTS ${db}.tiered CASCADE`);
    return { ...EMPTY_META };
  }

  await connection.run(`CREATE SCHEMA IF NOT EXISTS ${db}.tiered`);

  const buildUnionView = async (
    tableName: "events" | "sessions",
    parts: Row[],
  ): Promise<{ hotColSelect: string; partitionInfos: ColdPartitionInfo[] }> => {
    const cols = await tableColumnInfos(connection, db, tableName);
    const hotColSelect = cols.map((c) => ident(c.name)).join(",");
    const branches: string[] = [`SELECT ${hotColSelect} FROM ${db}.main.${ident(tableName)}`];
    // Group cold partitions by their tombstoned exclusion set so clean partitions share one read_parquet([...]).
    const groups = new Map<
      string,
      {
        excluded: string[];
        entries: Array<{ path: string; minTs: number; maxTs: number; sites: ReadonlySet<string> | null }>;
      }
    >();
    for (const p of parts) {
      const excluded = (JSON.parse(String(p.excluded_sites_json || "[]")) as string[]).sort();
      const key = JSON.stringify(excluded);
      let g = groups.get(key);
      if (!g) {
        g = { excluded, entries: [] };
        groups.set(key, g);
      }
      let sites: ReadonlySet<string> | null = null;
      try {
        const parsedSites = JSON.parse(String(p.sites_json || "null"));
        if (Array.isArray(parsedSites)) sites = new Set(parsedSites.map(String));
      } catch {
        sites = null;
      }
      g.entries.push({
        path: resolveColdPath(dataDir, String(p.path)),
        minTs: Number(p.min_ts),
        maxTs: Number(p.max_ts),
        sites,
      });
    }
    const partitionInfos: ColdPartitionInfo[] = [];
    for (const [groupKey, g] of groups.entries()) {
      const list = g.entries.map((e) => quote(e.path)).join(",");
      const where = g.excluded.length
        ? ` WHERE site_id NOT IN (${g.excluded.map(quote).join(",")})`
        : "";
      // Inspect EVERY partition's Parquet schema (DESCRIBE read_parquet([...]) without
      // union_by_name only inspects the first file's footer and misses schema evolution).
      // Grouping by exact (excludedKey, columnNames+types) keeps the fast non-union_by_name
      // scan for every homogeneous cohort while preserving real column values on newer files.
      const schemaRows = await queryRows(
        connection,
        `SELECT file_name,
                to_json(list(name))::VARCHAR AS cols_json,
                to_json(list(coalesce(type,'') || ':' || coalesce(logical_type,'') || ':' || coalesce(converted_type,'') || ':' || coalesce(scale::VARCHAR,'') || ':' || coalesce(precision::VARCHAR,'')))::VARCHAR AS types_json
         FROM parquet_schema([${list}])
         WHERE num_children IS NULL
         GROUP BY file_name`,
      ).catch(() => [] as Row[]);
      const byFile = new Map<string, { cols: string[]; sig: string }>();
      for (const r of schemaRows) {
        const colsJson = String(r.cols_json || "[]");
        const typesJson = String(r.types_json || "[]");
        try {
          byFile.set(String(r.file_name), {
            cols: JSON.parse(colsJson) as string[],
            sig: `${colsJson}|${typesJson}`,
          });
        } catch {}
      }
      const allResolved = g.entries.every((e) => byFile.has(e.path));
      if (allResolved) {
        const cohorts = new Map<string, { cols: Set<string>; entries: typeof g.entries }>();
        for (const e of g.entries) {
          const info = byFile.get(e.path)!;
          let cohort = cohorts.get(info.sig);
          if (!cohort) {
            cohort = { cols: new Set(info.cols), entries: [] };
            cohorts.set(info.sig, cohort);
          }
          cohort.entries.push(e);
        }
        let cohortIdx = 0;
        for (const cohort of cohorts.values()) {
          const subGroupKey = `${groupKey}\0s${cohortIdx++}`;
          const subList = cohort.entries.map((e) => quote(e.path)).join(",");
          const coldColSelect = cols
            .map((c) => {
              if (cohort.cols.has(c.name)) return ident(c.name);
              const fallback =
                c.columnDefault !== null ? `CAST(${c.columnDefault} AS ${c.dataType})` : `CAST(NULL AS ${c.dataType})`;
              return `${fallback} AS ${ident(c.name)}`;
            })
            .join(",");
          branches.push(`SELECT ${coldColSelect} FROM read_parquet([${subList}])${where}`);
          for (const e of cohort.entries) {
            partitionInfos.push({
              path: e.path,
              minTs: e.minTs,
              maxTs: e.maxTs,
              sites: e.sites,
              excludedSites: g.excluded,
              groupKey: subGroupKey,
              coldColSelect,
              uniformSchema: true,
            });
          }
        }
      } else {
        const described = await queryRows(
          connection,
          `DESCRIBE SELECT * FROM read_parquet([${list}], union_by_name=true)`,
        );
        const presentCols = new Set(described.map((r) => String(r.column_name)));
        const coldColSelect = cols
          .map((c) => {
            if (presentCols.has(c.name)) return ident(c.name);
            const fallback =
              c.columnDefault !== null ? `CAST(${c.columnDefault} AS ${c.dataType})` : `CAST(NULL AS ${c.dataType})`;
            return `${fallback} AS ${ident(c.name)}`;
          })
          .join(",");
        branches.push(`SELECT ${coldColSelect} FROM read_parquet([${list}], union_by_name=true)${where}`);
        for (const e of g.entries) {
          partitionInfos.push({
            path: e.path,
            minTs: e.minTs,
            maxTs: e.maxTs,
            sites: e.sites,
            excludedSites: g.excluded,
            groupKey,
            coldColSelect,
            uniformSchema: false,
          });
        }
      }
    }
    await connection.run(
      `CREATE OR REPLACE VIEW ${db}.tiered.${ident(tableName)} AS ${branches.join(" UNION ALL ")}`,
    );
    return { hotColSelect, partitionInfos };
  };

  const evView = await buildUnionView("events", eventParts);
  const sesView = await buildUnionView("sessions", sessionParts);

  // Mirror auxiliary metadata/import tables as lightweight passthrough views in `${db}.tiered`.
  const existing = new Set(
    (
      await queryRows(
        connection,
        `SELECT table_name FROM duckdb_tables() WHERE database_name=? AND schema_name='main'`,
        [db],
      )
    ).map((r) => String(r.table_name)),
  );
  for (const tbl of PASSTHROUGH_TABLES) {
    if (existing.has(tbl)) {
      await connection.run(
        `CREATE OR REPLACE VIEW ${db}.tiered.${ident(tbl)} AS SELECT * FROM ${db}.main.${ident(tbl)}`,
      );
    }
  }

  return {
    hasColdEvents,
    hasColdSessions,
    maxColdEventTs,
    maxColdSessionTs,
    pendingCompactions,
    hotEventSelect: evView.hotColSelect,
    hotSessionSelect: sesView.hotColSelect,
    eventPartitions: evView.partitionInfos,
    sessionPartitions: sesView.partitionInfos,
  };
}

/**
 * Builds partition-pruned hot+cold table expressions for `[rangeStart, rangeEnd)` (and optional
 * `siteId`), so queries only open Parquet files that actually overlap the requested window and site.
 */
export function buildPrunedTableSources(
  db: string,
  meta: ColdTierMeta | undefined,
  rangeStart?: number,
  rangeEnd?: number,
  siteId?: string,
): { events: string; sessions: string } | undefined {
  if (!meta || (!meta.hasColdEvents && !meta.hasColdSessions)) return undefined;
  const buildOne = (
    table: "events" | "sessions",
    hotSelect: string | undefined,
    parts: readonly ColdPartitionInfo[] | undefined,
    minBound: number | undefined,
    maxBound: number | undefined,
  ): string => {
    if (!parts || !parts.length || !hotSelect) return `${db}.main.${table}`;
    const matched: ColdPartitionInfo[] = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      if (minBound !== undefined && p.maxTs < minBound) continue;
      if (maxBound !== undefined && table === "events" && p.minTs >= maxBound) continue;
      if (siteId !== undefined) {
        if (p.sites && !p.sites.has(siteId)) continue;
        if (p.excludedSites.includes(siteId)) continue;
      }
      matched.push(p);
    }
    if (!matched.length) return `${db}.main.${table}`;
    // If every single cold partition matched and no per-site tombstone pruning applied, use the pre-built view.
    if (matched.length === parts.length && siteId === undefined) {
      return `${db}.tiered.${table}`;
    }
    const branches = [`SELECT ${hotSelect} FROM ${db}.main.${table}`];
    const grouped = new Map<
      string,
      { excluded: readonly string[]; coldColSelect: string; uniformSchema: boolean; paths: string[] }
    >();
    for (const p of matched) {
      let g = grouped.get(p.groupKey);
      if (!g) {
        g = {
          excluded: p.excludedSites,
          coldColSelect: p.coldColSelect,
          uniformSchema: p.uniformSchema,
          paths: [],
        };
        grouped.set(p.groupKey, g);
      }
      g.paths.push(p.path);
    }
    for (const g of grouped.values()) {
      const list = g.paths.map(quote).join(",");
      const unionOpt = g.uniformSchema ? "" : ", union_by_name=true";
      const where =
        siteId === undefined && g.excluded.length
          ? ` WHERE site_id NOT IN (${g.excluded.map(quote).join(",")})`
          : "";
      branches.push(`SELECT ${g.coldColSelect} FROM read_parquet([${list}]${unionOpt})${where}`);
    }
    return `(${branches.join(" UNION ALL ")})`;
  };
  const sesMin = rangeStart !== undefined ? rangeStart - SESSION_WINDOW_MS : undefined;
  const sesMax = rangeEnd !== undefined ? rangeEnd + SESSION_WINDOW_MS : undefined;
  return {
    events: buildOne("events", meta.hotEventSelect, meta.eventPartitions, rangeStart, rangeEnd),
    sessions: buildOne("sessions", meta.hotSessionSelect, meta.sessionPartitions, sesMin, sesMax),
  };
}

/**
 * Checks whether any active cold partition for `siteId` overlaps `[start, end]`.
 * Used to reject dimension/clock repairs across cold-archived boundaries instead of splitting hot/cold state.
 */
export async function hasColdOverlap(
  connection: DuckDBConnection,
  db: string,
  siteId: string,
  start: number,
  end: number,
): Promise<boolean> {
  if (!(await hasColdPartitionsTable(connection, db))) return false;
  const parts = await queryRows(
    connection,
    `SELECT sites_json, excluded_sites_json FROM ${db}.cold_partitions WHERE min_ts <= ? AND max_ts >= ?`,
    [BigInt(end), BigInt(start)],
  );
  for (const p of parts) {
    const sites = JSON.parse(String(p.sites_json || "[]")) as string[];
    const excluded = new Set(JSON.parse(String(p.excluded_sites_json || "[]")) as string[]);
    if (sites.includes(siteId) && !excluded.has(siteId)) return true;
  }
  return false;
}

/**
 * Exports completed UTC calendar days strictly older than `hotRetentionDays` from hot `.duckdb`
 * into sorted Zstd Parquet files (`ORDER BY site_id, received_at`), then atomically registers
 * them in `cold_partitions`, removes archived rows from hot tables, and refreshes `${db}.tiered`.
 */
export async function archiveColdDays(
  connection: DuckDBConnection,
  db: string,
  dataDir: string,
  storage: StorageOptions,
  options: { hotRetentionDays?: number; now?: number; maxDaysPerRun?: number } = {},
): Promise<{ result: ColdArchiveResult; meta: ColdTierMeta }> {
  const hotDays = options.hotRetentionDays ?? 7;
  if (!Number.isInteger(hotDays) || hotDays < 1 || hotDays > 3650) {
    throw new HttpError(400, "hotRetentionDays must be an integer between 1 and 3650");
  }
  const now = options.now ?? Date.now();
  if (!Number.isSafeInteger(now) || now < 0 || now > 8_640_000_000_000_000) {
    throw new HttpError(400, "now must be a valid epoch millisecond integer");
  }
  const maxDays = options.maxDaysPerRun ?? 14;
  if (!Number.isInteger(maxDays) || maxDays < 1 || maxDays > 90) {
    throw new HttpError(400, "maxDaysPerRun must be an integer between 1 and 90");
  }
  if (storage.backend === "object-local") {
    throw new HttpError(409, "Cold Parquet tiering is not supported on object-local storage");
  }
  // Whole completed UTC days strictly before `cutoff` (UTC midnight minus hotRetentionDays).
  const todayUtcStart = Math.floor(now / MS_PER_DAY) * MS_PER_DAY;
  const cutoff = todayUtcStart - hotDays * MS_PER_DAY;

  // Discover distinct completed UTC days BEFORE creating `cold_partitions` so teams with nothing
  // to archive remain untouched and compatible with NativeMigration.
  const eventDays = await queryRows(
    connection,
    `SELECT DISTINCT (floor(received_at / ${MS_PER_DAY})::BIGINT * ${MS_PER_DAY})::VARCHAR AS day_start
     FROM ${db}.events
     WHERE source_id = 'native' AND received_at < ?
     ORDER BY 1 ASC LIMIT ?`,
    [BigInt(cutoff), maxDays],
  );
  const sessionDays = await queryRows(
    connection,
    `SELECT DISTINCT (floor(last_at / ${MS_PER_DAY})::BIGINT * ${MS_PER_DAY})::VARCHAR AS day_start
     FROM ${db}.sessions
     WHERE import_id IS NULL AND last_at < ?
     ORDER BY 1 ASC LIMIT ?`,
    [BigInt(cutoff), maxDays],
  );
  const candidateStarts = [
    ...new Set([
      ...eventDays.map((r) => Number(r.day_start)),
      ...sessionDays.map((r) => Number(r.day_start)),
    ]),
  ]
    .filter((d) => Number.isSafeInteger(d) && d + MS_PER_DAY <= cutoff)
    .sort((a, b) => a - b)
    .slice(0, maxDays);

  if (!candidateStarts.length) {
    const meta = await rebuildTieredViews(connection, db, dataDir);
    return {
      result: { archivedDays: [], archivedEvents: 0, archivedSessions: 0, coldBytesWritten: 0 },
      meta,
    };
  }

  const archivedDays: string[] = [];
  let archivedEvents = 0;
  let archivedSessions = 0;
  let coldBytesWritten = 0;
  let tableEnsured = false;
  let mutated = false;

  const eventCols = (await tableColumnInfos(connection, db, "events")).map((c) => ident(c.name)).join(",");
  const sessionCols = (await tableColumnInfos(connection, db, "sessions")).map((c) => ident(c.name)).join(",");

  let meta: ColdTierMeta = { ...EMPTY_META };
  try {
    for (const dayStart of candidateStarts) {
      const dayEnd = dayStart + MS_PER_DAY;
      const dayUtc = new Date(dayStart).toISOString().slice(0, 10);
      let dayArchivedAnything = false;

      // 1. Archive hot native events for this UTC day (excluding sessions still straddling >= cutoff).
      const evWhere = `e.source_id = 'native' AND e.received_at >= ${dayStart} AND e.received_at < ${dayEnd}
        AND NOT EXISTS (SELECT 1 FROM ${db}.sessions s WHERE s.site_id = e.site_id AND s.id = e.session_id AND s.last_at >= ${cutoff})`;
      const evCount = Number(
        (await queryRows(connection, `SELECT count(*)::VARCHAR AS n FROM ${db}.events e WHERE ${evWhere}`))[0]?.n ?? 0,
      );
      if (evCount > 0) {
        if (!tableEnsured) {
          await ensureColdPartitionsTable(connection, db);
          tableEnsured = true;
        }
        const partId = crypto.randomUUID();
        const target = coldPartitionTarget(dataDir, storage, db, "events", dayUtc, partId);
        let movedToFinal = false;
        try {
          await connection.run(
            `COPY (
              SELECT ${eventCols} FROM ${db}.events e
              WHERE ${evWhere}
              ORDER BY e.site_id, e.received_at, e.sequence, e.id
            ) TO ${quote(target.tmpPath)} (
              FORMAT PARQUET,
              COMPRESSION ZSTD,
              COMPRESSION_LEVEL ${PARQUET_ZSTD_LEVEL},
              ROW_GROUP_SIZE ${PARQUET_ROW_GROUP_SIZE}
            )`,
          );
          const stats = (
            await queryRows(
              connection,
              `SELECT count(*)::VARCHAR AS n,
                      min(received_at)::VARCHAR AS min_ts,
                      max(received_at)::VARCHAR AS max_ts,
                      min(site_id) AS min_site,
                      max(site_id) AS max_site,
                      to_json(list(DISTINCT site_id ORDER BY site_id))::VARCHAR AS sites_json
               FROM read_parquet(${quote(target.tmpPath)})`,
            )
          )[0]!;
          const writtenRows = Number(stats.n);
          if (writtenRows !== evCount) {
            throw new Error(`Cold events export count mismatch for ${dayUtc}: expected ${evCount}, got ${writtenRows}`);
          }
          if (target.isLocal) {
            renameSync(target.tmpPath, target.finalPath);
            movedToFinal = true;
          }
          const fileBytes = await statColdFileBytes(dataDir, storage, target.storedPath);

          await connection.run("BEGIN TRANSACTION");
          try {
            await connection.run(
              `INSERT INTO ${db}.cold_partitions
                (id, table_name, day_utc, day_start, day_end, min_ts, max_ts, min_site_id, max_site_id, sites_json, excluded_sites_json, row_count, file_bytes, path, created_at)
               VALUES (?, 'events', ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?)`,
              [
                partId,
                dayUtc,
                BigInt(dayStart),
                BigInt(dayEnd),
                BigInt(stats.min_ts),
                BigInt(stats.max_ts),
                String(stats.min_site),
                String(stats.max_site),
                String(stats.sites_json),
                BigInt(writtenRows),
                BigInt(fileBytes),
                target.storedPath,
                BigInt(Date.now()),
              ],
            );
            await connection.run(`DELETE FROM ${db}.events e WHERE ${evWhere}`);
            await connection.run("COMMIT");
          } catch (err) {
            await connection.run("ROLLBACK").catch(() => {});
            await removeColdFile(dataDir, storage, target.storedPath);
            throw err;
          }
          archivedEvents += writtenRows;
          coldBytesWritten += fileBytes;
          dayArchivedAnything = true;
          mutated = true;
        } catch (err) {
          if (!movedToFinal) {
            await removeColdFile(dataDir, storage, target.isLocal ? target.tmpPath : target.storedPath);
          }
          throw err;
        }
      }

      // 2. Archive closed hot native sessions whose last_at falls in this UTC day.
      const sessWhere = `s.import_id IS NULL AND s.last_at >= ${dayStart} AND s.last_at < ${dayEnd}
        AND NOT EXISTS (SELECT 1 FROM ${db}.events e WHERE e.site_id = s.site_id AND e.session_id = s.id AND e.received_at >= ${cutoff})`;
      const sessCount = Number(
        (await queryRows(connection, `SELECT count(*)::VARCHAR AS n FROM ${db}.sessions s WHERE ${sessWhere}`))[0]?.n ?? 0,
      );
      if (sessCount > 0) {
        if (!tableEnsured) {
          await ensureColdPartitionsTable(connection, db);
          tableEnsured = true;
        }
        const partId = crypto.randomUUID();
        const target = coldPartitionTarget(dataDir, storage, db, "sessions", dayUtc, partId);
        let movedToFinal = false;
        try {
          await connection.run(
            `COPY (
              SELECT ${sessionCols} FROM ${db}.sessions s
              WHERE ${sessWhere}
              ORDER BY s.site_id, s.last_at, s.started_at, s.id
            ) TO ${quote(target.tmpPath)} (
              FORMAT PARQUET,
              COMPRESSION ZSTD,
              COMPRESSION_LEVEL ${PARQUET_ZSTD_LEVEL},
              ROW_GROUP_SIZE ${PARQUET_ROW_GROUP_SIZE}
            )`,
          );
          const stats = (
            await queryRows(
              connection,
              `SELECT count(*)::VARCHAR AS n,
                      min(last_at)::VARCHAR AS min_ts,
                      max(last_at)::VARCHAR AS max_ts,
                      min(site_id) AS min_site,
                      max(site_id) AS max_site,
                      to_json(list(DISTINCT site_id ORDER BY site_id))::VARCHAR AS sites_json
               FROM read_parquet(${quote(target.tmpPath)})`,
            )
          )[0]!;
          const writtenRows = Number(stats.n);
          if (writtenRows !== sessCount) {
            throw new Error(`Cold sessions export count mismatch for ${dayUtc}: expected ${sessCount}, got ${writtenRows}`);
          }
          if (target.isLocal) {
            renameSync(target.tmpPath, target.finalPath);
            movedToFinal = true;
          }
          const fileBytes = await statColdFileBytes(dataDir, storage, target.storedPath);

          await connection.run("BEGIN TRANSACTION");
          try {
            await connection.run(
              `INSERT INTO ${db}.cold_partitions
                (id, table_name, day_utc, day_start, day_end, min_ts, max_ts, min_site_id, max_site_id, sites_json, excluded_sites_json, row_count, file_bytes, path, created_at)
               VALUES (?, 'sessions', ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?)`,
              [
                partId,
                dayUtc,
                BigInt(dayStart),
                BigInt(dayEnd),
                BigInt(stats.min_ts),
                BigInt(stats.max_ts),
                String(stats.min_site),
                String(stats.max_site),
                String(stats.sites_json),
                BigInt(writtenRows),
                BigInt(fileBytes),
                target.storedPath,
                BigInt(Date.now()),
              ],
            );
            await connection.run(`DELETE FROM ${db}.sessions s WHERE ${sessWhere}`);
            await connection.run("COMMIT");
          } catch (err) {
            await connection.run("ROLLBACK").catch(() => {});
            await removeColdFile(dataDir, storage, target.storedPath);
            throw err;
          }
          archivedSessions += writtenRows;
          coldBytesWritten += fileBytes;
          dayArchivedAnything = true;
          mutated = true;
        } catch (err) {
          if (!movedToFinal) {
            await removeColdFile(dataDir, storage, target.isLocal ? target.tmpPath : target.storedPath);
          }
          throw err;
        }
      }

      if (dayArchivedAnything) archivedDays.push(dayUtc);
    }
  } finally {
    // Always refresh tiered views if any partition committed, even on a mid-loop error,
    // so archived days are never hidden from reports.
    if (mutated) {
      meta = await rebuildTieredViews(connection, db, dataDir);
    }
  }

  if (!mutated) {
    meta = await rebuildTieredViews(connection, db, dataDir);
  } else {
    await checkpointCatalog(connection, db);
  }
  return {
    result: { archivedDays, archivedEvents, archivedSessions, coldBytesWritten },
    meta,
  };
}

/**
 * Checks Parquet RowGroup `min/max` statistics on `site_id` to confirm whether a file
 * can possibly contain `siteId` before scanning or rewriting it.
 */
async function parquetMayContainSite(
  connection: DuckDBConnection,
  resolvedPath: string,
  siteId: string,
): Promise<boolean> {
  try {
    const rows = await queryRows(
      connection,
      `SELECT 1 FROM parquet_metadata(${quote(resolvedPath)})
       WHERE path_in_schema = 'site_id'
         AND (stats_min_value IS NULL OR stats_min_value <= ?)
         AND (stats_max_value IS NULL OR stats_max_value >= ?)
       LIMIT 1`,
      [siteId, siteId],
    );
    return rows.length > 0;
  } catch {
    return true;
  }
}

/**
 * O(1) retention pruning for cold Parquet partitions:
 * - Single-site expired partitions without straddling-session references are dropped in O(1).
 * - Multi-site, cutoff-straddling, or session-referenced partitions are rewritten atomically
 *   preserving the exact same straddling-session & surviving-attached-event invariants as hot pruning.
 * - Old Parquet files are unlinked ONLY after `${db}.tiered` views are rebuilt.
 */
export async function pruneColdPartitionsForRetention(
  connection: DuckDBConnection,
  db: string,
  dataDir: string,
  storage: StorageOptions,
  siteId: string,
  cutoff: number,
): Promise<{ result: ColdPruneResult; meta: ColdTierMeta }> {
  if (!(await hasColdPartitionsTable(connection, db))) {
    return {
      result: { droppedPartitions: 0, rewrittenPartitions: 0, removedEvents: 0, removedSessions: 0 },
      meta: { ...EMPTY_META },
    };
  }
  const parts = await queryRows(
    connection,
    `SELECT * FROM ${db}.cold_partitions WHERE min_ts < ? ORDER BY day_start, id`,
    [BigInt(cutoff)],
  );
  if (!parts.length) {
    const meta = await rebuildTieredViews(connection, db, dataDir);
    return {
      result: { droppedPartitions: 0, rewrittenPartitions: 0, removedEvents: 0, removedSessions: 0 },
      meta,
    };
  }

  // Ensure `${db}.tiered` views exist before checking cross-tier straddling session guards.
  await rebuildTieredViews(connection, db, dataDir);

  // Gather the tiny boundary set of sessions straddling `cutoff` or referenced by surviving events >= cutoff.
  const activeStraddling = await queryRows(
    connection,
    `SELECT DISTINCT id FROM ${db}.tiered.sessions WHERE site_id=? AND last_at >= ? AND started_at < ?`,
    [siteId, BigInt(cutoff), BigInt(cutoff)],
  );
  const survivingAttached = await queryRows(
    connection,
    `SELECT DISTINCT session_id FROM ${db}.tiered.events WHERE site_id=? AND session_id != '' AND received_at >= ? AND received_at <= ?`,
    [siteId, BigInt(cutoff), BigInt(cutoff + SESSION_WINDOW_MS)],
  );
  const protectedEventSessionSet = new Set<string>();
  for (const r of activeStraddling) protectedEventSessionSet.add(String(r.id));
  for (const r of survivingAttached) protectedEventSessionSet.add(String(r.session_id));

  const survivingRefSessions = await queryRows(
    connection,
    `SELECT DISTINCT e.session_id
     FROM ${db}.tiered.events e
     JOIN ${db}.tiered.sessions s ON s.site_id = e.site_id AND s.id = e.session_id
     WHERE e.site_id=? AND e.session_id != '' AND e.received_at >= ? AND s.last_at < ?`,
    [siteId, BigInt(cutoff), BigInt(cutoff)],
  );
  const protectedSessionSet = new Set<string>(protectedEventSessionSet);
  for (const r of survivingRefSessions) protectedSessionSet.add(String(r.session_id));

  const protectedEventSessionIds = [...protectedEventSessionSet];
  const protectedSessionIds = [...protectedSessionSet];

  let droppedPartitions = 0;
  let rewrittenPartitions = 0;
  let removedEvents = 0;
  let removedSessions = 0;
  let mutated = false;
  const toRemove: string[] = [];
  let meta: ColdTierMeta = { ...EMPTY_META };

  try {
    for (const p of parts) {
      const sites = JSON.parse(String(p.sites_json || "[]")) as string[];
      const excluded = new Set(JSON.parse(String(p.excluded_sites_json || "[]")) as string[]);
      const remainingSites = sites.filter((s) => !excluded.has(s));
      if (!remainingSites.includes(siteId)) continue;

      const tableName = String(p.table_name) as "events" | "sessions";
      const maxTs = Number(p.max_ts);
      const oldStoredPath = String(p.path);
      const oldResolvedPath = resolveColdPath(dataDir, oldStoredPath);
      const oldCount = Number(p.row_count);
      const protectedIds = tableName === "events" ? protectedEventSessionIds : protectedSessionIds;

      // O(1) whole-partition drop: entire partition is strictly < cutoff, belongs solely to `siteId`,
      // and no straddling/surviving-event session needs rows from it.
      if (maxTs < cutoff && remainingSites.length === 1 && protectedIds.length === 0) {
        let removedForSite = oldCount;
        if (excluded.size > 0) {
          removedForSite = Number(
            (
              await queryRows(
                connection,
                `SELECT count(*)::VARCHAR AS n FROM read_parquet(${quote(oldResolvedPath)}) WHERE site_id=?`,
                [siteId],
              )
            )[0]?.n ?? 0,
          );
        }
        await connection.run("BEGIN TRANSACTION");
        try {
          await connection.run(`DELETE FROM ${db}.cold_partitions WHERE id=?`, [String(p.id)]);
          await connection.run("COMMIT");
        } catch (err) {
          await connection.run("ROLLBACK").catch(() => {});
          throw err;
        }
        mutated = true;
        toRemove.push(oldStoredPath);
        droppedPartitions++;
        if (tableName === "events") removedEvents += removedForSite;
        else removedSessions += removedForSite;
        continue;
      }

      // Selective prune for multi-site, boundary-straddling, or protected-session partitions.
      const tsCol = tableName === "events" ? "received_at" : "last_at";
      const idCol = tableName === "events" ? "session_id" : "id";
      const nativeGuard = tableName === "events" ? "source_id = 'native'" : "import_id IS NULL";
      const protectedGuard = protectedIds.length ? ` AND ${idCol} NOT IN ${sqlIdList(protectedIds)}` : "";
      const prunePred = `site_id = ${quote(siteId)} AND ${nativeGuard} AND ${tsCol} < ${cutoff}${protectedGuard}`;
      const excludedAnd = excluded.size ? ` AND site_id NOT IN (${[...excluded].map(quote).join(",")})` : "";
      const keepWhere = `NOT (${prunePred})${excludedAnd}`;

      const counts = (
        await queryRows(
          connection,
          `SELECT count(*) FILTER (WHERE ${prunePred})::VARCHAR AS removed,
                  count(*) FILTER (WHERE ${keepWhere})::VARCHAR AS kept
           FROM read_parquet(${quote(oldResolvedPath)})`,
        )
      )[0]!;
      const removed = Number(counts.removed ?? 0);
      const keepCount = Number(counts.kept ?? 0);
      if (removed === 0) continue;

      if (keepCount === 0) {
        await connection.run("BEGIN TRANSACTION");
        try {
          await connection.run(`DELETE FROM ${db}.cold_partitions WHERE id=?`, [String(p.id)]);
          await connection.run("COMMIT");
        } catch (err) {
          await connection.run("ROLLBACK").catch(() => {});
          throw err;
        }
        mutated = true;
        toRemove.push(oldStoredPath);
        droppedPartitions++;
      } else {
        const newPartId = crypto.randomUUID();
        const target = coldPartitionTarget(dataDir, storage, db, tableName, String(p.day_utc), newPartId);
        const orderCols = tableName === "events" ? "site_id, received_at, sequence, id" : "site_id, last_at, started_at, id";
        let movedToFinal = false;
        try {
          await connection.run(
            `COPY (
              SELECT * FROM read_parquet(${quote(oldResolvedPath)})
              WHERE ${keepWhere}
              ORDER BY ${orderCols}
            ) TO ${quote(target.tmpPath)} (
              FORMAT PARQUET,
              COMPRESSION ZSTD,
              COMPRESSION_LEVEL ${PARQUET_ZSTD_LEVEL},
              ROW_GROUP_SIZE ${PARQUET_ROW_GROUP_SIZE}
            )`,
          );
          const stats = (
            await queryRows(
              connection,
              `SELECT count(*)::VARCHAR AS n,
                      min(${tsCol})::VARCHAR AS min_ts,
                      max(${tsCol})::VARCHAR AS max_ts,
                      min(site_id) AS min_site,
                      max(site_id) AS max_site,
                      to_json(list(DISTINCT site_id ORDER BY site_id))::VARCHAR AS sites_json
               FROM read_parquet(${quote(target.tmpPath)})`,
            )
          )[0]!;
          if (target.isLocal) {
            renameSync(target.tmpPath, target.finalPath);
            movedToFinal = true;
          }
          const fileBytes = await statColdFileBytes(dataDir, storage, target.storedPath);

          await connection.run("BEGIN TRANSACTION");
          try {
            await connection.run(
              `UPDATE ${db}.cold_partitions
               SET min_ts=?, max_ts=?, min_site_id=?, max_site_id=?, sites_json=?, excluded_sites_json='[]', row_count=?, file_bytes=?, path=?
               WHERE id=?`,
              [
                BigInt(stats.min_ts),
                BigInt(stats.max_ts),
                String(stats.min_site),
                String(stats.max_site),
                String(stats.sites_json),
                BigInt(stats.n),
                BigInt(fileBytes),
                target.storedPath,
                String(p.id),
              ],
            );
            await connection.run("COMMIT");
          } catch (err) {
            await connection.run("ROLLBACK").catch(() => {});
            await removeColdFile(dataDir, storage, target.storedPath);
            throw err;
          }
          mutated = true;
          toRemove.push(oldStoredPath);
          rewrittenPartitions++;
        } catch (err) {
          if (!movedToFinal) {
            await removeColdFile(dataDir, storage, target.isLocal ? target.tmpPath : target.storedPath);
          }
          throw err;
        }
      }
      if (tableName === "events") removedEvents += removed;
      else removedSessions += removed;
    }
  } finally {
    if (mutated) {
      meta = await rebuildTieredViews(connection, db, dataDir);
      // Unlink replaced/dropped Parquet files ONLY after `${db}.tiered` views no longer reference them.
      for (const p of toRemove) await removeColdFile(dataDir, storage, p);
    }
  }

  if (!mutated) {
    meta = await rebuildTieredViews(connection, db, dataDir);
  }
  return {
    result: { droppedPartitions, rewrittenPartitions, removedEvents, removedSessions },
    meta,
  };
}

/**
 * Deletes a site from cold Parquet partitions using partition & RowGroup `min/max` pruning:
 * - Partitions outside `[min_site_id, max_site_id]` or missing `siteId` in RowGroup metadata are skipped in O(1).
 * - Single-site partitions are unlinked immediately in O(1) after views refresh.
 * - Shared multi-site partitions are tombstoned immediately (invisible to all queries in <50ms)
 *   and physically rewritten asynchronously by `compactColdPartitions()`.
 */
export async function deleteSiteFromColdPartitions(
  connection: DuckDBConnection,
  db: string,
  dataDir: string,
  storage: StorageOptions,
  siteId: string,
): Promise<{ result: ColdDeleteResult; meta: ColdTierMeta }> {
  if (!(await hasColdPartitionsTable(connection, db))) {
    return {
      result: { droppedPartitions: 0, tombstonedPartitions: 0, skippedPartitions: 0, removedEvents: 0, removedSessions: 0 },
      meta: { ...EMPTY_META },
    };
  }
  const parts = await queryRows(connection, `SELECT * FROM ${db}.cold_partitions ORDER BY day_start, id`);
  let droppedPartitions = 0;
  let tombstonedPartitions = 0;
  let skippedPartitions = 0;
  let removedEvents = 0;
  let removedSessions = 0;
  const toRemove: string[] = [];

  await connection.run("BEGIN TRANSACTION");
  try {
    for (const p of parts) {
      const minSite = String(p.min_site_id);
      const maxSite = String(p.max_site_id);
      const sites = JSON.parse(String(p.sites_json || "[]")) as string[];
      const excluded = new Set(JSON.parse(String(p.excluded_sites_json || "[]")) as string[]);
      const remaining = sites.filter((s) => !excluded.has(s));

      // O(1) metadata + Parquet RowGroup min/max pruning.
      if (siteId < minSite || siteId > maxSite || !remaining.includes(siteId)) {
        skippedPartitions++;
        continue;
      }
      const oldStoredPath = String(p.path);
      const oldResolvedPath = resolveColdPath(dataDir, oldStoredPath);
      if (!(await parquetMayContainSite(connection, oldResolvedPath, siteId))) {
        skippedPartitions++;
        continue;
      }

      const tableName = String(p.table_name) as "events" | "sessions";
      if (remaining.length === 1) {
        // Single-site (or last active site) partition: drop catalog row & schedule unlink after view rebuild.
        let removedForSite = Number(p.row_count);
        if (excluded.size > 0) {
          removedForSite = Number(
            (
              await queryRows(
                connection,
                `SELECT count(*)::VARCHAR AS n FROM read_parquet(${quote(oldResolvedPath)}) WHERE site_id=?`,
                [siteId],
              )
            )[0]?.n ?? 0,
          );
        }
        await connection.run(`DELETE FROM ${db}.cold_partitions WHERE id=?`, [String(p.id)]);
        toRemove.push(oldStoredPath);
        droppedPartitions++;
        if (tableName === "events") removedEvents += removedForSite;
        else removedSessions += removedForSite;
      } else {
        // Shared partition: instant tombstone for immediate logical erasure; physical rewrite runs in background.
        const siteRows = Number(
          (
            await queryRows(
              connection,
              `SELECT count(*)::VARCHAR AS n FROM read_parquet(${quote(oldResolvedPath)}) WHERE site_id=?`,
              [siteId],
            )
          )[0]?.n ?? 0,
        );
        excluded.add(siteId);
        await connection.run(
          `UPDATE ${db}.cold_partitions SET excluded_sites_json=? WHERE id=?`,
          [JSON.stringify([...excluded].sort()), String(p.id)],
        );
        tombstonedPartitions++;
        if (tableName === "events") removedEvents += siteRows;
        else removedSessions += siteRows;
      }
    }
    await connection.run("COMMIT");
  } catch (err) {
    await connection.run("ROLLBACK").catch(() => {});
    throw err;
  }

  // Rebuild tiered views BEFORE deleting old Parquet files so no query ever observes a dangling path.
  const meta = await rebuildTieredViews(connection, db, dataDir);
  for (const path of toRemove) await removeColdFile(dataDir, storage, path);
  return {
    result: { droppedPartitions, tombstonedPartitions, skippedPartitions, removedEvents, removedSessions },
    meta,
  };
}

/**
 * Background physical compaction: rewrites any tombstoned shared cold Parquet partitions
 * to permanently remove deleted sites' rows from disk/object storage.
 */
export async function compactColdPartitions(
  connection: DuckDBConnection,
  db: string,
  dataDir: string,
  storage: StorageOptions,
  maxPartitionsPerRun = 8,
): Promise<{ compacted: number; dropped: number; meta: ColdTierMeta }> {
  if (!Number.isInteger(maxPartitionsPerRun) || maxPartitionsPerRun < 1 || maxPartitionsPerRun > 64) {
    throw new HttpError(400, "maxPartitionsPerRun must be an integer between 1 and 64");
  }
  if (!(await hasColdPartitionsTable(connection, db))) {
    return {
      compacted: 0,
      dropped: 0,
      meta: { ...EMPTY_META },
    };
  }
  const parts = await queryRows(
    connection,
    `SELECT * FROM ${db}.cold_partitions WHERE excluded_sites_json != '[]' ORDER BY day_start, id LIMIT ?`,
    [maxPartitionsPerRun],
  );
  let compacted = 0;
  let dropped = 0;
  let mutated = false;
  const toRemove: string[] = [];
  let meta: ColdTierMeta = { ...EMPTY_META };

  try {
    for (const p of parts) {
      const excluded = JSON.parse(String(p.excluded_sites_json || "[]")) as string[];
      if (!excluded.length) continue;
      const tableName = String(p.table_name) as "events" | "sessions";
      const tsCol = tableName === "events" ? "received_at" : "last_at";
      const oldStoredPath = String(p.path);
      const oldResolvedPath = resolveColdPath(dataDir, oldStoredPath);
      const keepWhere = `site_id NOT IN (${excluded.map(quote).join(",")})`;

      const keepCount = Number(
        (
          await queryRows(
            connection,
            `SELECT count(*)::VARCHAR AS n FROM read_parquet(${quote(oldResolvedPath)}) WHERE ${keepWhere}`,
          )
        )[0]?.n ?? 0,
      );
      if (keepCount === 0) {
        await connection.run("BEGIN TRANSACTION");
        try {
          await connection.run(`DELETE FROM ${db}.cold_partitions WHERE id=?`, [String(p.id)]);
          await connection.run("COMMIT");
        } catch (err) {
          await connection.run("ROLLBACK").catch(() => {});
          throw err;
        }
        mutated = true;
        toRemove.push(oldStoredPath);
        dropped++;
        continue;
      }

      const newPartId = crypto.randomUUID();
      const target = coldPartitionTarget(dataDir, storage, db, tableName, String(p.day_utc), newPartId);
      const orderCols = tableName === "events" ? "site_id, received_at, sequence, id" : "site_id, last_at, started_at, id";
      let movedToFinal = false;
      try {
        await connection.run(
          `COPY (
            SELECT * FROM read_parquet(${quote(oldResolvedPath)})
            WHERE ${keepWhere}
            ORDER BY ${orderCols}
          ) TO ${quote(target.tmpPath)} (
            FORMAT PARQUET,
            COMPRESSION ZSTD,
            COMPRESSION_LEVEL ${PARQUET_ZSTD_LEVEL},
            ROW_GROUP_SIZE ${PARQUET_ROW_GROUP_SIZE}
          )`,
        );
        const stats = (
          await queryRows(
            connection,
            `SELECT count(*)::VARCHAR AS n,
                    min(${tsCol})::VARCHAR AS min_ts,
                    max(${tsCol})::VARCHAR AS max_ts,
                    min(site_id) AS min_site,
                    max(site_id) AS max_site,
                    to_json(list(DISTINCT site_id ORDER BY site_id))::VARCHAR AS sites_json
             FROM read_parquet(${quote(target.tmpPath)})`,
          )
        )[0]!;
        if (target.isLocal) {
          renameSync(target.tmpPath, target.finalPath);
          movedToFinal = true;
        }
        const fileBytes = await statColdFileBytes(dataDir, storage, target.storedPath);

        await connection.run("BEGIN TRANSACTION");
        try {
          await connection.run(
            `UPDATE ${db}.cold_partitions
             SET min_ts=?, max_ts=?, min_site_id=?, max_site_id=?, sites_json=?, excluded_sites_json='[]', row_count=?, file_bytes=?, path=?
             WHERE id=?`,
            [
              BigInt(stats.min_ts),
              BigInt(stats.max_ts),
              String(stats.min_site),
              String(stats.max_site),
              String(stats.sites_json),
              BigInt(stats.n),
              BigInt(fileBytes),
              target.storedPath,
              String(p.id),
            ],
          );
          await connection.run("COMMIT");
        } catch (err) {
          await connection.run("ROLLBACK").catch(() => {});
          await removeColdFile(dataDir, storage, target.storedPath);
          throw err;
        }
        mutated = true;
        toRemove.push(oldStoredPath);
        compacted++;
      } catch (err) {
        if (!movedToFinal) {
          await removeColdFile(dataDir, storage, target.isLocal ? target.tmpPath : target.storedPath);
        }
        throw err;
      }
    }
  } finally {
    if (mutated) {
      meta = await rebuildTieredViews(connection, db, dataDir);
      for (const path of toRemove) await removeColdFile(dataDir, storage, path);
    }
  }

  if (!mutated) {
    meta = await rebuildTieredViews(connection, db, dataDir);
  }
  return { compacted, dropped, meta };
}

export async function getColdTierStats(
  connection: DuckDBConnection,
  db: string,
): Promise<ColdTierStats> {
  const hotEv = Number((await queryRows(connection, `SELECT count(*)::VARCHAR AS n FROM ${db}.events`))[0]?.n ?? 0);
  const hotSess = Number((await queryRows(connection, `SELECT count(*)::VARCHAR AS n FROM ${db}.sessions`))[0]?.n ?? 0);
  if (!(await hasColdPartitionsTable(connection, db))) {
    return {
      partitions: 0,
      eventPartitions: 0,
      sessionPartitions: 0,
      coldEvents: 0,
      coldSessions: 0,
      coldBytes: 0,
      hotEvents: hotEv,
      hotSessions: hotSess,
      pendingCompactions: 0,
    };
  }
  const agg = (
    await queryRows(
      connection,
      `SELECT count(*)::VARCHAR AS partitions,
              count(*) FILTER (WHERE table_name='events')::VARCHAR AS ev_parts,
              count(*) FILTER (WHERE table_name='sessions')::VARCHAR AS sess_parts,
              coalesce(sum(row_count) FILTER (WHERE table_name='events'), 0)::VARCHAR AS cold_events,
              coalesce(sum(row_count) FILTER (WHERE table_name='sessions'), 0)::VARCHAR AS cold_sessions,
              coalesce(sum(file_bytes), 0)::VARCHAR AS cold_bytes,
              count(*) FILTER (WHERE excluded_sites_json != '[]')::VARCHAR AS pending_compactions
       FROM ${db}.cold_partitions`,
    )
  )[0]!;
  return {
    partitions: Number(agg.partitions),
    eventPartitions: Number(agg.ev_parts),
    sessionPartitions: Number(agg.sess_parts),
    coldEvents: Number(agg.cold_events),
    coldSessions: Number(agg.cold_sessions),
    coldBytes: Number(agg.cold_bytes),
    hotEvents: hotEv,
    hotSessions: hotSess,
    pendingCompactions: Number(agg.pending_compactions),
  };
}
