import type { DuckDBConnection } from "@duckdb/node-api";
import {
  HttpError,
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
    ALTER TABLE ${db}.bot_events ADD COLUMN IF NOT EXISTS detector VARCHAR DEFAULT '';`);
}
export async function insertBots(
  c: DuckDBConnection,
  db: string,
  batch: QueueBatch<BotReceipt>,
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
        !["crawler", "preview", "automation", "blocked_network"].includes(
          e.category,
        ) ||
        !["both", "plausible", "isbot", "blocklist"].includes(e.detector),
    )
  )
    throw new Error("Invalid bot batch");
  await c.run("BEGIN TRANSACTION");
  try {
    await c.run(`DELETE FROM ${db}.bot_events WHERE received_at < ?`, [
      BigInt(cutoff),
    ]);
    if (rows.length)
      await c.run(
        `INSERT INTO ${db}.bot_events (id,site_id,received_at,name,hostname,pathname,bot,category,detector)
      SELECT e.id,e.siteId,e.receivedAt,e.name,e.hostname,e.pathname,e.bot,e.category,e.detector
      FROM (SELECT unnest(from_json(?, '[{"id":"VARCHAR","siteId":"VARCHAR","receivedAt":"BIGINT","name":"VARCHAR","hostname":"VARCHAR","pathname":"VARCHAR","bot":"VARCHAR","category":"VARCHAR","detector":"VARCHAR"}]')) AS e)
      ON CONFLICT DO NOTHING`,
        [JSON.stringify(rows)],
      );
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
): Promise<BotReport> {
  if (
    typeof search !== "string" ||
    search.length > 200 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 100000
  )
    throw new HttpError(400, "Invalid bot report search or offset");
  if (q.filters?.length)
    throw new HttpError(400, "Bot reports use their own search filter");
  const start = Math.max(q.start, Date.now() - 30 * 86400000);
  const sql = `FROM ${db}.bot_events WHERE site_id=? AND received_at>=? AND received_at<?
    AND (?='' OR contains(lower(bot || ' ' || hostname || pathname || ' ' || name),lower(?)))`;
  const args = [q.siteId, BigInt(start), BigInt(q.end), search, search];
  const summary = (
    await c.runAndReadAll(
      `SELECT count(*) AS events, count(*) FILTER (WHERE detector='isbot') AS counted, count(DISTINCT (bot, category, detector, hostname, pathname, name)) AS total ${sql}`,
      args,
    )
  ).getRowObjectsJson()[0]!;
  const rows = (
    await c.runAndReadAll(
      `SELECT bot,category,detector,hostname,pathname,name,count(*) AS events,max(received_at) AS "lastSeen" ${sql}
    GROUP BY bot,category,detector,hostname,pathname,name ORDER BY events DESC,bot,category,detector,hostname,pathname,name LIMIT 26 OFFSET ?`,
      [...args, offset],
    )
  ).getRowObjectsJson();
  return {
    total: Number(summary.total),
    events: Number(summary.events),
    counted: Number(summary.counted),
    hasMore: rows.length > 25,
    rows: rows
      .slice(0, 25)
      .map((r) => ({
        ...r,
        events: Number(r.events),
        lastSeen: Number(r.lastSeen),
      })) as BotReport["rows"],
  };
}
