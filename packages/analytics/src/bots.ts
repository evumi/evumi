import type { NativeMutation } from "./native-mutations";
import type { DuckDBConnection } from "@duckdb/node-api";
import {
  BOT_CATEGORIES,
  HttpError,
  type BotCategory,
  type BotReceipt,
  type BotReport,
  type QueueBatch,
  type ReportRequest,
} from "@evumi/shared";

export async function createBotTable(c: DuckDBConnection, db: string) {
  await c.run(`CREATE TABLE IF NOT EXISTS ${db}.bot_events (
    id VARCHAR PRIMARY KEY, site_id VARCHAR NOT NULL, received_at BIGINT NOT NULL,
    name VARCHAR NOT NULL, hostname VARCHAR NOT NULL, pathname VARCHAR NOT NULL,
    bot VARCHAR NOT NULL, category VARCHAR NOT NULL);
    CREATE INDEX IF NOT EXISTS bot_events_time ON ${db}.bot_events(received_at);
    CREATE TABLE IF NOT EXISTS ${db}.bot_event_detectors (id VARCHAR PRIMARY KEY, detector VARCHAR NOT NULL);`);
}
// bot_events keeps the column layout of earlier releases, whose analytics service
// inserts positionally. A rolled-back analytics service therefore keeps working; the
// detector is stored beside it. Queue messages from earlier collectors have no
// detector: they are stored without one and reported as "" (not recorded).
const detectors: readonly string[] = ["both", "plausible", "isbot", "blocklist"];
export async function insertBots(
  c: DuckDBConnection,
  db: string,
  batch: QueueBatch<BotReceipt>,
  beforeCommit?: (mutation: NativeMutation) => Promise<void>,
) {
  const cutoff = Date.now() - 30 * 86400000;
  const rows = batch.events.filter((e) => e.receivedAt >= cutoff);
  if (
    rows.some(
      (e) =>
        e.teamId !== batch.teamId ||
        !e.id ||
        !e.siteId ||
        !Number.isSafeInteger(e.receivedAt) ||
        !(BOT_CATEGORIES as readonly string[]).includes(e.category) ||
        (e.detector !== undefined && !detectors.includes(e.detector)),
    )
  )
    throw new Error("Invalid bot batch");
  await c.run("BEGIN TRANSACTION");
  try {
    await c.run(`DELETE FROM ${db}.bot_events WHERE received_at < ?`, [
      BigInt(cutoff),
    ]);
    // Also removes detectors orphaned by an earlier release's retention.
    await c.run(`DELETE FROM ${db}.bot_event_detectors d WHERE NOT EXISTS (SELECT 1 FROM ${db}.bot_events b WHERE b.id=d.id)`);
    if (rows.length)
      await c.run(
        `INSERT INTO ${db}.bot_events (id,site_id,received_at,name,hostname,pathname,bot,category)
      SELECT e.id,e.siteId,e.receivedAt,e.name,e.hostname,e.pathname,e.bot,e.category
      FROM (SELECT unnest(from_json(?, '[{"id":"VARCHAR","siteId":"VARCHAR","receivedAt":"BIGINT","name":"VARCHAR","hostname":"VARCHAR","pathname":"VARCHAR","bot":"VARCHAR","category":"VARCHAR"}]')) AS e)
      ON CONFLICT DO NOTHING`,
        [JSON.stringify(rows)],
      );
    const detected = rows.filter((e) => e.detector !== undefined).map((e) => ({ id: e.id, detector: e.detector }));
    if (detected.length)
      await c.run(
        `INSERT INTO ${db}.bot_event_detectors SELECT d.id,d.detector
      FROM (SELECT unnest(from_json(?, '[{"id":"VARCHAR","detector":"VARCHAR"}]')) AS d) ON CONFLICT DO NOTHING`,
        [JSON.stringify(detected)],
      );
    if (beforeCommit) await beforeCommit({kind:'bots',cutoff,rows:rows.map(e=>({
      id:e.id,site_id:e.siteId,received_at:e.receivedAt,name:e.name,hostname:e.hostname,pathname:e.pathname,bot:e.bot,category:e.category,
    })),detectors:detected});
    await c.run("COMMIT");
  } catch (error) {
    await c.run("ROLLBACK").catch(() => {});
    throw error;
  }
}
export async function botReport(
  c: DuckDBConnection,
  db: string,
  q: ReportRequest,
  search: string,
  offset: number,
  limit = 25,
  category?: BotCategory,
): Promise<BotReport> {
  if (
    typeof search !== "string" ||
    search.length > 200 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 100000 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    throw new HttpError(400, "Invalid bot report search, offset or limit");
  if (
    category !== undefined &&
    (typeof category !== "string" ||
      !(BOT_CATEGORIES as readonly string[]).includes(category))
  )
    throw new HttpError(400, "Invalid bot category");
  if (q.filters?.length)
    throw new HttpError(400, "Bot reports use their own search filter");
  const start = Math.max(q.start, Date.now() - 30 * 86400000);
  const categoryClause = category !== undefined ? " AND b.category=?" : "";
  const sql = `FROM (SELECT b.*,coalesce(d.detector,'') detector FROM ${db}.bot_events b LEFT JOIN ${db}.bot_event_detectors d ON d.id=b.id
    WHERE b.site_id=? AND b.received_at>=? AND b.received_at<?${categoryClause}
    AND (?='' OR contains(lower(b.bot || ' ' || b.hostname || b.pathname || ' ' || b.name),lower(?))))`;
  const args = [
    q.siteId,
    BigInt(start),
    BigInt(q.end),
    ...(category !== undefined ? [category] : []),
    search,
    search,
  ];
  const summary = (
    await c.runAndReadAll(
      `SELECT count(*) AS events, count(*) FILTER (WHERE detector='isbot') AS counted, count(DISTINCT (bot, category, detector, hostname, pathname, name)) AS total ${sql}`,
      args,
    )
  ).getRowObjectsJson()[0]!;
  const rows = (
    await c.runAndReadAll(
      `SELECT bot,category,detector,hostname,pathname,name,count(*) AS events,max(received_at) AS "lastSeen" ${sql}
    GROUP BY bot,category,detector,hostname,pathname,name ORDER BY events DESC,bot,category,detector,hostname,pathname,name LIMIT ? OFFSET ?`,
      [...args, limit + 1, offset],
    )
  ).getRowObjectsJson();
  return {
    total: Number(summary.total),
    events: Number(summary.events),
    counted: Number(summary.counted),
    hasMore: rows.length > limit,
    rows: rows
      .slice(0, limit)
      .map((r) => ({
        ...r,
        events: Number(r.events),
        lastSeen: Number(r.lastSeen),
      })) as BotReport["rows"],
  };
}
