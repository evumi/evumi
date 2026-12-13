import type { DuckDBConnection, DuckDBValue } from "@duckdb/node-api";
import { schemas, type Dataset } from "@evumi/imports";
import {
  HttpError,
  hasBreakdownSessionMetrics,
  string,
  validBreakdownOrder,
  validDimension,
  validTimezone,
  type ReportDimension,
  type ReportRequest,
} from "@evumi/shared";
import {
  validRetentionDays,
  type SiteFullBreakdownExportResult,
  type SitePlausibleCsvFile,
  type SitePlausibleExportResult,
  type SitePurgeResult,
  type SiteRawEventsExportResult,
} from "../../shared/src/retention";
import { checkpointCatalog } from "./checkpoint";
import { HistoryReports } from "./history-reports";
import {
  SESSION_WINDOW_MS,
  channelFallbackSQL,
  excludeNonTrafficSQL,
  localTimestampSQL,
  nativePrecedenceSQL,
} from "./report-sql";

type Row = Record<string, unknown>;

const MS_PER_DAY = 86_400_000;
const MAX_RANGE_MS = 100 * 366 * MS_PER_DAY;
const DEFAULT_RAW_EXPORT_LIMIT = 250_000;
const MAX_RAW_EXPORT_LIMIT = 250_000;
const DEFAULT_BREAKDOWN_EXPORT_LIMIT = 50_000;
const MAX_BREAKDOWN_EXPORT_LIMIT = 50_000;
const MAX_PLAUSIBLE_TABLE_ROWS = 200_000;
const MAX_CSV_STRING_LENGTH = 8192;

const IMPORTED_TABLES = Object.keys(schemas) as Dataset[];

function assertDbIdentifier(db: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(db)) {
    throw new HttpError(400, "Invalid analytics catalog identifier");
  }
  return db;
}

function assertReadDbIdentifier(db: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*(\.tiered)?$/.test(db)) {
    throw new HttpError(400, "Invalid analytics catalog identifier");
  }
  return db;
}

function assertSiteId(siteId: string): string {
  return string(siteId, "siteId", 200);
}

function assertRange(range: { start: number; end: number }) {
  const { start, end } = range;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start ||
    end - start > MAX_RANGE_MS
  ) {
    throw new HttpError(
      400,
      "Date range must be a positive interval of at most 100 years",
    );
  }
}

async function queryRows(
  connection: DuckDBConnection,
  sql: string,
  values: DuckDBValue[] = [],
): Promise<Row[]> {
  return (await connection.runAndReadAll(sql, values)).getRowObjectsJson() as Row[];
}

async function existingTables(
  connection: DuckDBConnection,
  db: string,
): Promise<Set<string>> {
  const baseDb = db.endsWith(".tiered") ? db.slice(0, -".tiered".length) : db;
  const rows = await queryRows(
    connection,
    `SELECT table_name FROM duckdb_tables()
     WHERE (database_name = ? AND schema_name = 'main')
        OR (schema_name = ? AND database_name = current_database())`,
    [baseDb, baseDb],
  );
  return new Set(rows.map((r) => String(r.table_name)));
}

async function existingColumns(
  connection: DuckDBConnection,
  db: string,
  table: string,
): Promise<Set<string>> {
  const rows = await queryRows(
    connection,
    `SELECT column_name FROM duckdb_columns()
     WHERE table_name = ?
       AND ((database_name = ? AND schema_name = 'main')
         OR (schema_name = ? AND database_name = current_database()))`,
    [table, db, db],
  );
  return new Set(rows.map((r) => String(r.column_name)));
}

async function countWhere(
  connection: DuckDBConnection,
  table: string,
  where: string,
  values: DuckDBValue[],
): Promise<number> {
  const rows = await queryRows(
    connection,
    `SELECT count(*)::VARCHAR AS n FROM ${table} WHERE ${where}`,
    values,
  );
  return Number(rows[0]?.n ?? 0);
}

/**
 * Escapes a single CSV field according to RFC 4180 and neutralizes spreadsheet
 * formula injection (`=`, `+`, `-`, `@`, TAB, CR) on string values.
 */
export function csvCell(
  value: unknown,
  options: { formulaEscape?: boolean; maxLength?: number } = {},
): string {
  if (value === null || value === undefined) return "";
  let text = String(value).replaceAll("\0", "");
  if (options.maxLength && text.length > options.maxLength) {
    text = text.slice(0, options.maxLength);
  }
  if (options.formulaEscape !== false && /^[=+\-@\t\r]/.test(text)) {
    text = "'" + text;
  }
  if (/[",\r\n]/.test(text)) {
    return '"' + text.replaceAll('"', '""') + '"';
  }
  return text;
}

/** Serializes header + rows to RFC 4180 CSV with CRLF line endings. */
export function toCsv(
  columns: readonly string[],
  rows: readonly Row[],
  options: {
    numericColumns?: ReadonlySet<string>;
    formulaEscape?: boolean;
    maxStringLength?: number;
  } = {},
): string {
  const lines: string[] = [columns.join(",")];
  const numeric = options.numericColumns;
  const escapeFormula = options.formulaEscape !== false;
  for (const row of rows) {
    const cells = columns.map((col) => {
      const value = row[col];
      if (value === null || value === undefined) return "";
      if (numeric?.has(col)) {
        return csvCell(value, { formulaEscape: false });
      }
      return csvCell(value, {
        formulaEscape: escapeFormula,
        maxLength: options.maxStringLength,
      });
    });
    lines.push(cells.join(","));
  }
  return lines.join("\r\n") + "\r\n";
}

export type DeleteSiteAnalyticsResult = {
  events: number;
  sessions: number;
  bots: number;
};

/**
 * Transactionally removes all analytics rows for `siteId` across every team
 * DuckDB table (native events/sessions, bots, Plausible/GA4 imports, CE
 * migrations, and repair audit tables), leaving sibling sites untouched, then
 * runs CHECKPOINT on file-backed catalogs.
 *
 * Caller must hold AnalyticsStore's serial gate and single connection.
 */
export async function deleteSiteAnalytics(
  connection: DuckDBConnection,
  db: string,
  siteId: string,
): Promise<DeleteSiteAnalyticsResult> {
  assertDbIdentifier(db);
  assertSiteId(siteId);
  const tables = await existingTables(connection, db);

  let events = 0;
  let sessions = 0;
  let bots = 0;

  await connection.run("BEGIN TRANSACTION");
  try {
    if (tables.has("events")) {
      events = await countWhere(connection, `${db}.events`, "site_id = ?", [
        siteId,
      ]);
      if (events > 0) {
        await connection.run(`DELETE FROM ${db}.events WHERE site_id = ?`, [
          siteId,
        ]);
      }
    }

    if (tables.has("sessions")) {
      sessions = await countWhere(connection, `${db}.sessions`, "site_id = ?", [
        siteId,
      ]);
      if (sessions > 0) {
        await connection.run(`DELETE FROM ${db}.sessions WHERE site_id = ?`, [
          siteId,
        ]);
      }
    }

    if (tables.has("bot_events")) {
      bots = await countWhere(connection, `${db}.bot_events`, "site_id = ?", [
        siteId,
      ]);
      if (bots > 0) {
        await connection.run(
          `DELETE FROM ${db}.bot_events WHERE site_id = ?`,
          [siteId],
        );
      }
      if (tables.has("bot_event_detectors")) {
        await connection.run(
          `DELETE FROM ${db}.bot_event_detectors d
           WHERE NOT EXISTS (SELECT 1 FROM ${db}.bot_events b WHERE b.id = d.id)`,
        );
      }
      if (tables.has("bot_event_crawls")) {
        await connection.run(
          `DELETE FROM ${db}.bot_event_crawls d
           WHERE NOT EXISTS (SELECT 1 FROM ${db}.bot_events b WHERE b.id = d.id)`,
        );
      }
    }

    // Plausible / GA4 import manifests and child tables
    let importIds: string[] = [];
    if (tables.has("import_manifests")) {
      importIds = (
        await queryRows(
          connection,
          `SELECT id FROM ${db}.import_manifests WHERE site_id = ?`,
          [siteId],
        )
      ).map((r) => String(r.id));
    }

    const importIdsJson = JSON.stringify(importIds);
    if (importIds.length > 0) {
      for (const table of IMPORTED_TABLES) {
        if (tables.has(table)) {
          await connection.run(
            `DELETE FROM ${db}.${table}
             WHERE import_id IN (SELECT unnest(from_json(?, '["VARCHAR"]')))`,
            [importIdsJson],
          );
        }
      }
      for (const table of ["import_files", "import_chunks"] as const) {
        if (tables.has(table)) {
          await connection.run(
            `DELETE FROM ${db}.${table}
             WHERE import_id IN (SELECT unnest(from_json(?, '["VARCHAR"]')))`,
            [importIdsJson],
          );
        }
      }
    }

    for (const table of [
      "import_native_precedence",
      "source_coverage",
    ] as const) {
      if (tables.has(table)) {
        if (importIds.length > 0) {
          await connection.run(
            `DELETE FROM ${db}.${table}
             WHERE site_id = ?
                OR import_id IN (SELECT unnest(from_json(?, '["VARCHAR"]')))`,
            [siteId, importIdsJson],
          );
        } else {
          await connection.run(`DELETE FROM ${db}.${table} WHERE site_id = ?`, [
            siteId,
          ]);
        }
      }
    }

    if (tables.has("import_manifests")) {
      await connection.run(
        `DELETE FROM ${db}.import_manifests WHERE site_id = ?`,
        [siteId],
      );
    }

    // CE migration staging tables
    if (tables.has("ce_manifests")) {
      const ceIds = (
        await queryRows(
          connection,
          `SELECT id FROM ${db}.ce_manifests WHERE site_id = ?`,
          [siteId],
        )
      ).map((r) => String(r.id));

      if (ceIds.length > 0) {
        const ceIdsJson = JSON.stringify(ceIds);
        for (const table of ["ce_files", "ce_chunks", "ce_records"] as const) {
          if (tables.has(table)) {
            await connection.run(
              `DELETE FROM ${db}.${table}
               WHERE import_id IN (SELECT unnest(from_json(?, '["VARCHAR"]')))`,
              [ceIdsJson],
            );
          }
        }
      }

      await connection.run(`DELETE FROM ${db}.ce_manifests WHERE site_id = ?`, [
        siteId,
      ]);
    }

    // Optional operator repair audit tables
    if (tables.has("dimension_repairs")) {
      if (tables.has("dimension_repair_rows")) {
        await connection.run(
          `DELETE FROM ${db}.dimension_repair_rows
           WHERE repair_id IN (SELECT id FROM ${db}.dimension_repairs WHERE site_id = ?)`,
          [siteId],
        );
      }
      await connection.run(
        `DELETE FROM ${db}.dimension_repairs WHERE site_id = ?`,
        [siteId],
      );
    }

    if (tables.has("clock_repairs")) {
      if (tables.has("clock_repair_rows")) {
        await connection.run(
          `DELETE FROM ${db}.clock_repair_rows
           WHERE repair_id IN (SELECT id FROM ${db}.clock_repairs WHERE site_id = ?)`,
          [siteId],
        );
      }
      await connection.run(
        `DELETE FROM ${db}.clock_repairs WHERE site_id = ?`,
        [siteId],
      );
    }

    await connection.run("COMMIT");
  } catch (error) {
    await connection.run("ROLLBACK").catch(() => {});
    throw error;
  }

  await checkpointCatalog(connection, db);
  return { events, sessions, bots };
}

/**
 * Deletes expired native events, sessions, and bot events older than
 * `now - retentionDays * 86_400_000` for a single site, then checkpoints the
 * database when rows were removed. Historical imports (including CE imports)
 * and active sessions straddling the cutoff are preserved intact.
 */
export async function pruneSiteRetention(
  connection: DuckDBConnection,
  db: string,
  siteId: string,
  retentionDays: number,
  now = Date.now(),
): Promise<SitePurgeResult> {
  assertDbIdentifier(db);
  assertSiteId(siteId);
  const days = validRetentionDays(retentionDays);
  if (days === null) {
    throw new HttpError(
      400,
      "Retention period must be configured before pruning expired data",
    );
  }
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new HttpError(400, "Invalid retention reference timestamp");
  }

  const cutoff = now - days * MS_PER_DAY;
  const tables = await existingTables(connection, db);
  const sessionCols = tables.has("sessions")
    ? await existingColumns(connection, db, "sessions")
    : new Set<string>();

  let deletedEvents = 0;
  let deletedSessions = 0;
  let deletedBots = 0;

  await connection.run("BEGIN TRANSACTION");
  try {
    if (tables.has("events")) {
      const activeSessionGuard = tables.has("sessions")
        ? ` AND NOT EXISTS (SELECT 1 FROM ${db}.sessions s WHERE s.site_id = e.site_id AND s.id = e.session_id AND s.last_at >= ?)`
        : "";
      // Preserve a session's events when an attached payment or diagnostic event (within
      // SESSION_WINDOW_MS after sessions.last_at) still survives >= cutoff.
      const survivingAttachedGuard = ` AND NOT EXISTS (SELECT 1 FROM ${db}.events e2 WHERE e2.site_id = e.site_id AND e.session_id != '' AND e2.session_id = e.session_id AND e2.received_at >= ? AND e2.received_at <= ?)`;
      const eventWhere = `e.site_id = ? AND e.source_id = 'native' AND e.received_at < ?${activeSessionGuard}${survivingAttachedGuard}`;
      const eventArgs: DuckDBValue[] = tables.has("sessions")
        ? [siteId, BigInt(cutoff), BigInt(cutoff), BigInt(cutoff), BigInt(cutoff + SESSION_WINDOW_MS)]
        : [siteId, BigInt(cutoff), BigInt(cutoff), BigInt(cutoff + SESSION_WINDOW_MS)];
      deletedEvents = await countWhere(
        connection,
        `${db}.events e`,
        eventWhere,
        eventArgs,
      );
      if (deletedEvents > 0) {
        await connection.run(
          `DELETE FROM ${db}.events e WHERE ${eventWhere}`,
          eventArgs,
        );
      }
    }

    if (tables.has("sessions")) {
      const nativeSessionGuard = sessionCols.has("import_id")
        ? " AND s.import_id IS NULL"
        : "";
      const unreferencedGuard = tables.has("events")
        ? ` AND NOT EXISTS (SELECT 1 FROM ${db}.events e WHERE e.site_id = s.site_id AND e.session_id = s.id)`
        : "";
      const sessionWhere = `s.site_id = ? AND s.last_at < ?${nativeSessionGuard}${unreferencedGuard}`;
      const sessionArgs: DuckDBValue[] = [siteId, BigInt(cutoff)];
      deletedSessions = await countWhere(
        connection,
        `${db}.sessions s`,
        sessionWhere,
        sessionArgs,
      );
      if (deletedSessions > 0) {
        await connection.run(
          `DELETE FROM ${db}.sessions s WHERE ${sessionWhere}`,
          sessionArgs,
        );
      }
    }

    if (tables.has("bot_events")) {
      deletedBots = await countWhere(
        connection,
        `${db}.bot_events`,
        "site_id = ? AND received_at < ?",
        [siteId, BigInt(cutoff)],
      );
      if (deletedBots > 0) {
        await connection.run(
          `DELETE FROM ${db}.bot_events WHERE site_id = ? AND received_at < ?`,
          [siteId, BigInt(cutoff)],
        );
        if (tables.has("bot_event_detectors")) {
          await connection.run(
            `DELETE FROM ${db}.bot_event_detectors d
             WHERE NOT EXISTS (SELECT 1 FROM ${db}.bot_events b WHERE b.id = d.id)`,
          );
        }
        if (tables.has("bot_event_crawls")) {
          await connection.run(
            `DELETE FROM ${db}.bot_event_crawls d
             WHERE NOT EXISTS (SELECT 1 FROM ${db}.bot_events b WHERE b.id = d.id)`,
          );
        }
      }
    }

    await connection.run("COMMIT");
  } catch (error) {
    await connection.run("ROLLBACK").catch(() => {});
    throw error;
  }

  if (deletedEvents + deletedSessions + deletedBots > 0) {
    await checkpointCatalog(connection, db);
  }

  return {
    siteId,
    cutoff,
    deletedEvents,
    deletedSessions,
    deletedBots,
  };
}

/**
 * Exports all 10 standard Plausible CSV datasets for a site and half-open UTC
 * range `[range.start, range.end)` bucketed by local calendar day in
 * `range.timezone`.
 *
 * Filenames (`imported_TABLE_YYYYMMDD_YYYYMMDD.csv`) and column headers match
 * `@evumi/imports` 100%, so the resulting ZIP archive can be re-imported cleanly.
 */
export async function exportPlausibleCsvTables(
  connection: DuckDBConnection,
  db: string,
  siteId: string,
  range: { start: number; end: number; timezone: string },
): Promise<SitePlausibleExportResult> {
  assertReadDbIdentifier(db);
  assertSiteId(siteId);
  assertRange(range);
  const timezone = validTimezone(range.timezone);
  const tables = await existingTables(connection, db);
  const precedenceSQL = tables.has("import_native_precedence")
    ? nativePrecedenceSQL(db, "e")
    : "";

  const startTs = localTimestampSQL("p.s", range.start, range.end, timezone);
  const endTs = localTimestampSQL("p.e", range.start, range.end, timezone);
  const bounds = (
    await queryRows(
      connection,
      `WITH p AS (SELECT CAST(? AS BIGINT) AS s, CAST(? AS BIGINT) AS e)
       SELECT
        strftime(${startTs}, '%Y-%m-%d') AS start_date,
        strftime(${endTs}, '%Y-%m-%d') AS end_date
       FROM p`,
      [BigInt(range.start), BigInt(range.end - 1)],
    )
  )[0]!;
  const startDate = String(bounds.start_date);
  let endDate = String(bounds.end_date);
  if (startDate > endDate) endDate = startDate;
  const dateSuffix = `${startDate.replaceAll("-", "")}_${endDate.replaceAll("-", "")}`;

  // Clamp local row dates to [startDate, endDate] so midnight DST fall-back
  // never emits a row date outside the filename bounds expected by @evumi/imports.
  const rawDateExpr = `strftime(${localTimestampSQL("e.received_at", range.start, range.end, timezone)}, '%Y-%m-%d')`;
  const dateExpr = `LEAST(GREATEST(${rawDateExpr}, '${startDate}'), '${endDate}')`;
  const channelExpr = `coalesce(nullif(e.acquisition_channel, ''), ${channelFallbackSQL})`;
  const baseArgs: DuckDBValue[] = [
    siteId,
    BigInt(range.start),
    BigInt(range.end),
    BigInt(range.start),
    BigInt(range.end),
    MAX_PLAUSIBLE_TABLE_ROWS,
  ];

  const runSessionDataset = async (
    groupDims: Array<{ expr: string; alias: string }>,
    options: { visitsCol?: string; extraWhere?: string } = {},
  ): Promise<Row[]> => {
    const visitsCol = options.visitsCol ?? "visits";
    const extraWhere = options.extraWhere ?? "";
    const dimSelects = groupDims.map((d) => `${d.expr} AS "${d.alias}"`).join(", ");
    const dimNames = groupDims.map((d) => `"${d.alias}"`).join(", ");
    const dimPrefix = dimSelects ? `, ${dimSelects}` : "";
    const groupSuffix = dimNames ? `, ${dimNames}` : "";
    const outDims = groupDims.map((d) => `c."${d.alias}"`).join(", ");
    const outPrefix = outDims ? `, ${outDims}` : "";
    const joinCond = [
      `c.date = s.date`,
      ...groupDims.map((d) => `c."${d.alias}" IS NOT DISTINCT FROM s."${d.alias}"`),
    ].join(" AND ");
    const orderDims = groupDims
      .map((d) => `c."${d.alias}" ASC NULLS LAST`)
      .join(", ");
    const orderSuffix = orderDims ? `, ${orderDims}` : "";

    return queryRows(
      connection,
      `WITH base AS (
        SELECT
          ${dateExpr} AS date${dimPrefix},
          e.visitor_id,
          e.session_id,
          e.name,
          s.is_bounce,
          GREATEST(0.0, (s.last_behavior_at - s.started_at) / 1000.0) AS duration_sec
        FROM ${db}.events e
        JOIN ${db}.sessions s ON e.session_id = s.id AND s.site_id = e.site_id
        WHERE e.site_id = ? AND e.received_at >= ? AND e.received_at < ?
          AND s.last_at >= ? AND s.started_at < ?
          AND ${excludeNonTrafficSQL("e")}${precedenceSQL}
          ${extraWhere}
      ),
      counts AS (
        SELECT
          date${groupSuffix},
          count(DISTINCT visitor_id)::VARCHAR AS visitors,
          count(DISTINCT session_id)::VARCHAR AS "${visitsCol}",
          count(*) FILTER (WHERE name = 'pageview')::VARCHAR AS pageviews
        FROM base
        GROUP BY date${groupSuffix}
      ),
      sess AS (
        SELECT
          date${groupSuffix},
          CAST(ROUND(coalesce(sum(duration_sec), 0)) AS UBIGINT)::VARCHAR AS visit_duration,
          count(*) FILTER (WHERE is_bounce)::VARCHAR AS bounces
        FROM (
          SELECT DISTINCT date${groupSuffix}, session_id, is_bounce, duration_sec
          FROM base
        ) d
        GROUP BY date${groupSuffix}
      )
      SELECT c.date${outPrefix}, c.visitors, c."${visitsCol}", s.visit_duration, s.bounces, c.pageviews
      FROM counts c
      JOIN sess s ON ${joinCond}
      ORDER BY c.date ASC${orderSuffix}
      LIMIT ?`,
      baseArgs,
    );
  };

  const makeFile = (dataset: Dataset, rows: Row[]): SitePlausibleCsvFile => {
    const schema = schemas[dataset];
    const columns = Object.keys(schema);
    const numericColumns = new Set(
      Object.entries(schema)
        .filter(([, kind]) => kind === "date" || kind === "u32" || kind === "u64")
        .map(([col]) => col),
    );
    return {
      filename: `${dataset}_${dateSuffix}.csv`,
      dataset,
      startDate,
      endDate,
      rows: rows.length,
      csv: toCsv(columns, rows, {
        numericColumns,
        formulaEscape: false,
        maxStringLength: MAX_CSV_STRING_LENGTH,
      }),
    };
  };

  // 1. imported_visitors
  const visitorsRows = await runSessionDataset([]);

  // 2. imported_sources
  const sourcesRows = await runSessionDataset([
    { expr: "coalesce(e.source, '')", alias: "source" },
    { expr: `coalesce(${channelExpr}, '')`, alias: "channel" },
    { expr: "coalesce(e.referrer, '')", alias: "referrer" },
    { expr: "coalesce(e.utm_source, '')", alias: "utm_source" },
    { expr: "coalesce(e.utm_medium, '')", alias: "utm_medium" },
    { expr: "coalesce(e.utm_campaign, '')", alias: "utm_campaign" },
    { expr: "coalesce(e.utm_content, '')", alias: "utm_content" },
    { expr: "coalesce(e.utm_term, '')", alias: "utm_term" },
  ]);

  // 3. imported_pages
  const pagesRows = await queryRows(
    connection,
    `WITH base AS (
      SELECT
        ${dateExpr} AS date,
        coalesce(e.hostname, '') AS hostname,
        coalesce(e.pathname, '') AS page,
        e.visitor_id,
        e.session_id,
        e.name,
        e.scroll_depth,
        e.engagement_time
      FROM ${db}.events e
      WHERE e.site_id = ? AND e.received_at >= ? AND e.received_at < ?
        AND e.name IN ('pageview', 'engagement')${precedenceSQL}
    ),
    counts AS (
      SELECT
        date,
        hostname,
        page,
        count(DISTINCT visitor_id) FILTER (WHERE name = 'pageview')::VARCHAR AS visitors,
        count(DISTINCT session_id) FILTER (WHERE name = 'pageview')::VARCHAR AS visits,
        count(*) FILTER (WHERE name = 'pageview')::VARCHAR AS pageviews
      FROM base
      GROUP BY date, hostname, page
      HAVING count(*) FILTER (WHERE name = 'pageview') > 0
    ),
    per_session AS (
      SELECT
        date,
        hostname,
        page,
        session_id,
        max(scroll_depth) FILTER (WHERE name = 'engagement' AND scroll_depth BETWEEN 0 AND 100) AS max_scroll,
        bool_or(name = 'engagement') AS has_engagement,
        GREATEST(0.0, sum(coalesce(engagement_time, 0)) / 1000.0) AS eng_sec
      FROM base
      GROUP BY date, hostname, page, session_id
    ),
    eng AS (
      SELECT
        date,
        hostname,
        page,
        CAST(coalesce(sum(max_scroll), 0) AS UBIGINT)::VARCHAR AS total_scroll_depth,
        count(*) FILTER (WHERE max_scroll IS NOT NULL)::VARCHAR AS total_scroll_depth_visits,
        CAST(ROUND(coalesce(sum(eng_sec) FILTER (WHERE has_engagement), 0)) AS UBIGINT)::VARCHAR AS total_time_on_page,
        count(*) FILTER (WHERE has_engagement)::VARCHAR AS total_time_on_page_visits
      FROM per_session
      GROUP BY date, hostname, page
    )
    SELECT
      c.date, c.hostname, c.page,
      c.visitors, c.visits, c.pageviews,
      e.total_scroll_depth, e.total_scroll_depth_visits,
      e.total_time_on_page, e.total_time_on_page_visits
    FROM counts c
    JOIN eng e ON c.date = e.date AND c.hostname = e.hostname AND c.page = e.page
    ORDER BY c.date ASC, c.hostname ASC, c.page ASC
    LIMIT ?`,
    [siteId, BigInt(range.start), BigInt(range.end), MAX_PLAUSIBLE_TABLE_ROWS],
  );

  // 4. imported_entry_pages
  const entryPagesRows = await runSessionDataset(
    [{ expr: "coalesce(s.entry_page, '')", alias: "entry_page" }],
    { visitsCol: "entrances", extraWhere: "AND coalesce(s.entry_page, '') != ''" },
  );

  // 5. imported_exit_pages
  const exitPagesRows = await runSessionDataset(
    [{ expr: "coalesce(s.exit_page, '')", alias: "exit_page" }],
    { visitsCol: "exits", extraWhere: "AND coalesce(s.exit_page, '') != ''" },
  );

  // 6. imported_custom_events
  const customEventsRows = await queryRows(
    connection,
    `SELECT
      ${dateExpr} AS date,
      e.name AS name,
      coalesce(json_extract_string(e.props, '/url'), '') AS link_url,
      coalesce(json_extract_string(e.props, '/path'), '') AS path,
      count(DISTINCT e.visitor_id)::VARCHAR AS visitors,
      count(*)::VARCHAR AS events
    FROM ${db}.events e
    WHERE e.site_id = ? AND e.received_at >= ? AND e.received_at < ?
      AND e.name != 'pageview' AND ${excludeNonTrafficSQL("e")}${precedenceSQL}
    GROUP BY date, name, link_url, path
    ORDER BY date ASC, name ASC, link_url ASC, path ASC
    LIMIT ?`,
    [siteId, BigInt(range.start), BigInt(range.end), MAX_PLAUSIBLE_TABLE_ROWS],
  );

  // 7. imported_locations
  const locationsRows = await runSessionDataset([
    { expr: "coalesce(e.country, '')", alias: "country" },
    { expr: "coalesce(e.region, '')", alias: "region" },
    {
      expr: "CASE WHEN e.city_geoname_id IS NULL THEN NULL ELSE e.city_geoname_id::VARCHAR END",
      alias: "city",
    },
    { expr: "coalesce(e.city, '')", alias: "city_name" },
  ]);

  // 8. imported_devices
  const devicesRows = await runSessionDataset([
    { expr: "coalesce(e.device, '')", alias: "device" },
  ]);

  // 9. imported_browsers
  const browsersRows = await runSessionDataset([
    { expr: "coalesce(e.browser, '')", alias: "browser" },
    { expr: "coalesce(e.browser_version, '')", alias: "browser_version" },
  ]);

  // 10. imported_operating_systems
  const osRows = await runSessionDataset([
    { expr: "coalesce(e.os, '')", alias: "operating_system" },
    { expr: "coalesce(e.os_version, '')", alias: "operating_system_version" },
  ]);

  const files: SitePlausibleCsvFile[] = [
    makeFile("imported_visitors", visitorsRows),
    makeFile("imported_sources", sourcesRows),
    makeFile("imported_pages", pagesRows),
    makeFile("imported_entry_pages", entryPagesRows),
    makeFile("imported_exit_pages", exitPagesRows),
    makeFile("imported_custom_events", customEventsRows),
    makeFile("imported_locations", locationsRows),
    makeFile("imported_devices", devicesRows),
    makeFile("imported_browsers", browsersRows),
    makeFile("imported_operating_systems", osRows),
  ];

  return {
    siteId,
    timezone,
    startDate,
    endDate,
    files,
  };
}

const RAW_EVENT_COLUMNS = [
  "id",
  "timestamp",
  "received_at",
  "session_id",
  "visitor_id",
  "name",
  "hostname",
  "pathname",
  "source",
  "referrer",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
  "country",
  "region",
  "city",
  "browser",
  "browser_version",
  "os",
  "os_version",
  "device",
  "scroll_depth",
  "engagement_time",
  "revenue_amount",
  "revenue_currency",
  "props",
] as const;

const RAW_EVENT_NUMERIC_COLUMNS = new Set<string>([
  "received_at",
  "scroll_depth",
  "engagement_time",
  "revenue_amount",
]);

function normalizeHiddenProperties(raw: unknown): Set<string> | null {
  if (raw === undefined || raw === null) return null;
  if (
    !Array.isArray(raw) ||
    raw.length > 1000 ||
    raw.some((k) => typeof k !== "string" || k.length > 200)
  ) {
    throw new HttpError(400, "Invalid hiddenProperties");
  }
  return raw.length ? new Set(raw) : null;
}

function parsePropsObject(raw: unknown): Record<string, unknown> {
  let parsed: unknown = {};
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = {};
    }
  } else if (raw && typeof raw === "object") {
    parsed = raw;
  }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

function stripHiddenProperties(
  raw: unknown,
  hidden: ReadonlySet<string> | null,
): Record<string, unknown> {
  const obj = parsePropsObject(raw);
  if (!hidden || !hidden.size) return obj;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!hidden.has(k)) {
      Object.defineProperty(out, k, {
        value: v,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

/**
 * Exports bounded raw events for a site and half-open range `[start, end)` in
 * CSV or NDJSON format. Only normalized analytics columns are selected; raw IP
 * addresses and User-Agent strings are never stored or exported.
 */
export async function exportRawEvents(
  connection: DuckDBConnection,
  db: string,
  siteId: string,
  range: { start: number; end: number },
  format: "csv" | "ndjson",
  limit = DEFAULT_RAW_EXPORT_LIMIT,
  hiddenProperties?: string[],
): Promise<SiteRawEventsExportResult> {
  assertReadDbIdentifier(db);
  assertSiteId(siteId);
  assertRange(range);
  if (format !== "csv" && format !== "ndjson") {
    throw new HttpError(400, "Raw events export format must be csv or ndjson");
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RAW_EXPORT_LIMIT) {
    throw new HttpError(
      400,
      `Raw events export limit must be an integer between 1 and ${MAX_RAW_EXPORT_LIMIT}`,
    );
  }
  const hidden = normalizeHiddenProperties(hiddenProperties);

  const rows = await queryRows(
    connection,
    `SELECT
      id,
      received_at,
      session_id,
      visitor_id,
      name,
      hostname,
      pathname,
      source,
      referrer,
      utm_source,
      utm_medium,
      utm_campaign,
      utm_content,
      utm_term,
      country,
      coalesce(region, '') AS region,
      coalesce(city, '') AS city,
      browser,
      coalesce(browser_version, '') AS browser_version,
      os,
      coalesce(os_version, '') AS os_version,
      device,
      scroll_depth,
      engagement_time,
      CAST(revenue_amount AS VARCHAR) AS revenue_amount,
      revenue_currency,
      CAST(props AS VARCHAR) AS props
    FROM ${db}.events
    WHERE site_id = ? AND received_at >= ? AND received_at < ?
    ORDER BY received_at ASC, sequence ASC, id ASC
    LIMIT ?`,
    [siteId, BigInt(range.start), BigInt(range.end), limit + 1],
  );

  const truncated = rows.length > limit;
  const page = rows.slice(0, limit);

  if (format === "ndjson") {
    const lines = page.map((r) => {
      const receivedAt = Number(r.received_at);
      const props = stripHiddenProperties(r.props, hidden);
      return JSON.stringify({
        id: r.id,
        timestamp: new Date(receivedAt).toISOString(),
        received_at: receivedAt,
        session_id: r.session_id,
        visitor_id: r.visitor_id,
        name: r.name,
        hostname: r.hostname,
        pathname: r.pathname,
        source: r.source,
        referrer: r.referrer,
        utm_source: r.utm_source,
        utm_medium: r.utm_medium,
        utm_campaign: r.utm_campaign,
        utm_content: r.utm_content,
        utm_term: r.utm_term,
        country: r.country,
        region: r.region,
        city: r.city,
        browser: r.browser,
        browser_version: r.browser_version,
        os: r.os,
        os_version: r.os_version,
        device: r.device,
        scroll_depth: r.scroll_depth === null ? null : Number(r.scroll_depth),
        engagement_time: Number(r.engagement_time),
        revenue_amount: r.revenue_amount ?? null,
        revenue_currency: r.revenue_currency ?? null,
        props,
      });
    });
    return {
      siteId,
      format,
      rows: page.length,
      truncated,
      content: lines.length ? lines.join("\n") + "\n" : "",
    };
  }

  const csvRows = page.map((r) => {
    const receivedAt = Number(r.received_at);
    return {
      ...r,
      timestamp: new Date(receivedAt).toISOString(),
      received_at: receivedAt,
      scroll_depth: r.scroll_depth === null ? "" : Number(r.scroll_depth),
      engagement_time: Number(r.engagement_time),
      revenue_amount: r.revenue_amount ?? "",
      revenue_currency: r.revenue_currency ?? "",
      props: hidden
        ? JSON.stringify(stripHiddenProperties(r.props, hidden))
        : typeof r.props === "string"
          ? r.props
          : JSON.stringify(r.props ?? {}),
    };
  });

  return {
    siteId,
    format,
    rows: page.length,
    truncated,
    content: toCsv(RAW_EVENT_COLUMNS, csvRows, {
      numericColumns: RAW_EVENT_NUMERIC_COLUMNS,
    }),
  };
}

export type FullBreakdownExportOptions = {
  dimension: ReportDimension;
  search?: string;
  limit?: number;
  sort?: unknown;
  direction?: unknown;
};

/**
 * Exports a full dimension breakdown (up to 50,000 rows) via `HistoryReports`,
 * breaking past the 100-row dashboard pagination cap while preserving exact
 * numeric metrics and combined native + imported history semantics.
 */
export async function exportFullBreakdownCsv(
  connection: DuckDBConnection,
  db: string,
  req: ReportRequest,
  options: FullBreakdownExportOptions,
): Promise<SiteFullBreakdownExportResult> {
  assertReadDbIdentifier(db);
  const dimension = validDimension(options.dimension);
  if (dimension === "goal") {
    throw new HttpError(400, "Goals are filters, not a breakdown dimension");
  }
  const limit = options.limit ?? DEFAULT_BREAKDOWN_EXPORT_LIMIT;
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_BREAKDOWN_EXPORT_LIMIT
  ) {
    throw new HttpError(
      400,
      `Breakdown export limit must be an integer between 1 and ${MAX_BREAKDOWN_EXPORT_LIMIT}`,
    );
  }
  const search = options.search ?? "";
  if (typeof search !== "string" || search.length > 2000) {
    throw new HttpError(400, "Invalid search");
  }
  const order = validBreakdownOrder(dimension, {
    sort: options.sort,
    direction: options.direction,
  });

  const report = await new HistoryReports(connection, db, req).breakdown(
    dimension,
    limit,
    search,
    0,
    order,
  );
  const sessionMetrics = hasBreakdownSessionMetrics(dimension);
  const hasPageEngagement =
    dimension === "page" &&
    report.rows.some((r) => r.timeOnPage != null || r.scrollDepth != null);
  const hasRevenue = report.rows.some(
    (r) => r.reportingRevenue != null || (r.revenue && r.revenue.length > 0),
  );
  const columns = [
    "name",
    "visitors",
    "pageviews",
    "events",
    ...(sessionMetrics ? ["bounce_rate", "visit_duration_seconds"] : []),
    ...(hasPageEngagement ? ["time_on_page_seconds", "scroll_depth_percent"] : []),
    ...(hasRevenue ? ["revenue_total", "revenue_currency"] : []),
  ];
  const numericColumns = new Set([
    "visitors",
    "pageviews",
    "events",
    "bounce_rate",
    "visit_duration_seconds",
    "time_on_page_seconds",
    "scroll_depth_percent",
    "revenue_total",
  ]);
  const rows: Row[] = report.rows.map((r) => {
    let revenueTotal: number | string = "";
    let revenueCurrency = "";
    if (hasRevenue) {
      if (r.reportingRevenue) {
        revenueTotal = r.reportingRevenue.total;
        revenueCurrency = r.reportingRevenue.currency;
      } else if (r.revenue && r.revenue.length === 1) {
        revenueTotal = r.revenue[0]!.total;
        revenueCurrency = r.revenue[0]!.currency;
      }
    }
    return {
      name: r.name,
      visitors: r.visitors,
      pageviews: r.pageviews,
      events: r.events,
      ...(sessionMetrics
        ? {
            bounce_rate: r.bounceRate ?? "",
            visit_duration_seconds: r.visitDuration ?? "",
          }
        : {}),
      ...(hasPageEngagement
        ? {
            time_on_page_seconds: r.timeOnPage ?? "",
            scroll_depth_percent: r.scrollDepth ?? "",
          }
        : {}),
      ...(hasRevenue
        ? {
            revenue_total: revenueTotal,
            revenue_currency: revenueCurrency,
          }
        : {}),
    };
  });

  return {
    siteId: req.siteId,
    dimension,
    rows: report.rows.length,
    truncated: report.hasMore,
    csv: toCsv(columns, rows, { numericColumns }),
  };
}
