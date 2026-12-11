import type { NativeMutation } from "./native-mutations";
import type { DuckDBConnection } from "@duckdb/node-api";
import { localTimestampSQL } from "./report-sql";
import {
  BOT_CATEGORIES,
  CRAWL_PURPOSES,
  HttpError,
  type CrawlReport,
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
    CREATE TABLE IF NOT EXISTS ${db}.bot_event_detectors (id VARCHAR PRIMARY KEY, detector VARCHAR NOT NULL);
    CREATE TABLE IF NOT EXISTS ${db}.bot_event_crawls (id VARCHAR PRIMARY KEY, status INTEGER NOT NULL, bytes BIGINT, purpose VARCHAR NOT NULL, operator VARCHAR NOT NULL, verified BOOLEAN NOT NULL);`);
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
        (e.detector !== undefined && !detectors.includes(e.detector)) ||
        (e.crawl !== undefined &&
          (!Number.isSafeInteger(e.crawl.status) ||
            !(CRAWL_PURPOSES as readonly string[]).includes(e.crawl.purpose) ||
            typeof e.crawl.operator !== "string" ||
            typeof e.crawl.verified !== "boolean")),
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
    await c.run(`DELETE FROM ${db}.bot_event_crawls d WHERE NOT EXISTS (SELECT 1 FROM ${db}.bot_events b WHERE b.id=d.id)`);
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
    const crawled = rows.filter((e) => e.crawl !== undefined).map((e) => ({ id: e.id, status: e.crawl!.status, bytes: e.crawl!.bytes, purpose: e.crawl!.purpose, operator: e.crawl!.operator, verified: e.crawl!.verified }));
    if (crawled.length)
      await c.run(
        `INSERT INTO ${db}.bot_event_crawls SELECT d.id,d.status,d.bytes,d.purpose,d.operator,d.verified
      FROM (SELECT unnest(from_json(?, '[{"id":"VARCHAR","status":"INTEGER","bytes":"BIGINT","purpose":"VARCHAR","operator":"VARCHAR","verified":"BOOLEAN"}]')) AS d) ON CONFLICT DO NOTHING`,
        [JSON.stringify(crawled)],
      );
    if (beforeCommit) await beforeCommit({kind:'bots',cutoff,crawls:crawled,rows:rows.map(e=>({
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
    AND NOT EXISTS (SELECT 1 FROM ${db}.bot_event_crawls k WHERE k.id=b.id)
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

/**
 * Server-side crawl records (POST /api/v1/crawls). They share bot_events with the tracker's bot
 * diagnostics, but their facts live in bot_event_crawls, and only this report reads them: the
 * diagnostic report above and every human metric exclude them.
 */
export async function crawlReport(c: DuckDBConnection, db: string, q: ReportRequest): Promise<CrawlReport> {
  if (q.filters?.length) throw new HttpError(400, "Crawler reports have no filters");
  const start = Math.max(q.start, Date.now() - 30 * 86400000);
  if (!(q.end > start)) {
    const interval = q.end - q.start <= 3 * 86400000 ? "hour" : "day";
    return { requests: 0, verified: 0, interval, series: [], bots: [], pages: [], statuses: [] };
  }
  const interval = q.end - start <= 3 * 86400000 ? "hour" : "day";
  const bucket = interval === "hour"
    ? "CAST(CAST(floor(b.received_at/3600000)*3600000 AS BIGINT) AS VARCHAR)"
    : `strftime(${localTimestampSQL("b.received_at", start, q.end, q.timezone)}, '%Y-%m-%d')`;
  const sql = `FROM ${db}.bot_events b JOIN ${db}.bot_event_crawls k ON k.id=b.id WHERE b.site_id=? AND b.received_at>=? AND b.received_at<?`;
  const args = [q.siteId, BigInt(start), BigInt(q.end)];
  const read = async (text: string) => (await c.runAndReadAll(text, args)).getRowObjectsJson();
  const [total] = await read(`SELECT count(*) AS requests, count(*) FILTER (WHERE k.verified) AS verified ${sql}`);
  const series = await read(`SELECT ${bucket} AS bucket, k.operator, count(*) AS requests ${sql} GROUP BY 1,2 ORDER BY 1,2`);
  const bots = await read(`SELECT b.bot, k.operator, k.purpose, count(*) AS requests, count(*) FILTER (WHERE k.verified) AS verified ${sql} GROUP BY 1,2,3 ORDER BY requests DESC, b.bot LIMIT 50`);
  const pages = await read(`SELECT b.hostname, b.pathname, count(*) AS requests, count(DISTINCT b.bot) AS bots, max(b.received_at) AS "lastSeen" ${sql} GROUP BY 1,2 ORDER BY requests DESC, b.hostname, b.pathname LIMIT 25`);
  const statuses = await read(`SELECT k.status, count(*) AS requests ${sql} GROUP BY 1 ORDER BY requests DESC, 1 LIMIT 30`);
  return {
    requests: Number(total!.requests),
    verified: Number(total!.verified),
    interval,
    series: series.map((r) => ({ bucket: String(r.bucket), operator: String(r.operator), requests: Number(r.requests) })),
    bots: bots.map((r) => ({ bot: String(r.bot), operator: String(r.operator), purpose: r.purpose as CrawlReport["bots"][number]["purpose"], requests: Number(r.requests), verified: Number(r.verified) })),
    pages: pages.map((r) => ({ hostname: String(r.hostname), pathname: String(r.pathname), requests: Number(r.requests), bots: Number(r.bots), lastSeen: Number(r.lastSeen) })),
    statuses: statuses.map((r) => ({ status: Number(r.status), requests: Number(r.requests) })),
  };
}
