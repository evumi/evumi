// DuckDB storage micro-benchmark for the events table and time bucketing.
//
//   bun run packages/analytics/benchmarks/storage.ts [--out result.json]
//
// Runs on synthetic rows in a temporary directory with the analytics process's
// resource shape (1 thread, 256MB). It measures DuckDB in-process only: no HTTP,
// queue, Redis or container limits, so it is not a capacity result.
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dropEventsPrimaryKey } from "../src/ingest-batch";
import { localTimestampSQL } from "../src/report-sql";

const memory = "256MB", dir = mkdtempSync(join(tmpdir(), "evumi-storage-bench-"));
const out = process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1] : undefined;
const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const p95 = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length * 0.95)]!;
const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;
const mb = (path: string) => round(statSync(path).size / 1e6, 0);

async function open(path: string, limit = memory) {
  const instance = await DuckDBInstance.create(path, { memory_limit: limit, threads: "1" });
  return { instance, c: await instance.connect() };
}
async function scalar(c: DuckDBConnection, sql: string) {
  return Number((await c.runAndReadAll(sql)).getRows()[0]![0]);
}
const columns = (key: boolean) => `id VARCHAR ${key ? "PRIMARY KEY" : "NOT NULL"}, site_id VARCHAR, received_at BIGINT, visitor_id VARCHAR, session_id VARCHAR, name VARCHAR, pathname VARCHAR, props JSON`;
async function load(path: string, rows: number, key: boolean) {
  // Building a keyed table this large needs more memory than the runtime limit.
  const { instance, c } = await open(path, key ? "4GB" : memory);
  await c.run(`CREATE TABLE events (${columns(key)})`);
  for (let at = 0; at < rows; at += 500_000)
    await c.run(`INSERT INTO events SELECT md5(i::VARCHAR)||'-'||i, 'site', i*10, md5((i%200000)::VARCHAR), md5((i%900000)::VARCHAR), 'pageview', '/p/'||(i%100), '{}' FROM range(${at}, ${Math.min(rows, at + 500_000)}) t(i)`);
  await c.run("CHECKPOINT");
  c.closeSync(); instance.closeSync();
}

/** 300 ingest-shaped batches of 128 rows after reopening at the runtime limit. */
async function writes(rows: number, key: boolean) {
  const path = join(dir, `writes-${key}-${rows}.duckdb`);
  await load(path, rows, key);
  const { instance, c } = await open(path);
  const types = JSON.stringify([{ id: "VARCHAR", site_id: "VARCHAR", received_at: "BIGINT", visitor_id: "VARCHAR", session_id: "VARCHAR", name: "VARCHAR", pathname: "VARCHAR", props: "JSON" }]);
  const latency: number[] = [];
  try {
    for (let b = 0; b < 300; b++) {
      const batch = Array.from({ length: 128 }, (_, i) => ({ id: crypto.randomUUID(), site_id: "site", received_at: rows * 10 + b * 128 + i, visitor_id: "v" + i, session_id: "s" + i, name: "pageview", pathname: "/x", props: "{}" }));
      const started = performance.now();
      await c.run("BEGIN");
      const ids = batch.map(r => r.id), marks = ids.map(() => "?").join(",");
      await c.run(key ? `SELECT id FROM events WHERE id IN (${marks})` : `SELECT id FROM events WHERE received_at>=? AND received_at<=? AND id IN (${marks})`, key ? ids : [BigInt(rows * 10 - 600_000), BigInt(rows * 10 + 600_000), ...ids]);
      await c.run(`INSERT INTO events SELECT r.* FROM (SELECT unnest(from_json(?, ?)) r)`, [JSON.stringify(batch), types]);
      await c.run("COMMIT");
      latency.push(performance.now() - started);
    }
    return { rows, primaryKey: key, fileMB: mb(path), batchP50Ms: round(median(latency), 2), batchP95Ms: round(p95(latency), 2), memoryAfterMB: round(await scalar(c, "SELECT sum(memory_usage_bytes)/1e6 FROM duckdb_memory()")) };
  } catch (error) {
    return { rows, primaryKey: key, fileMB: mb(path), error: String(error).split("\n")[0] };
  } finally { c.closeSync(); instance.closeSync(); }
}

/** A keyed table rebuilt in place by the production migration, at the runtime limit. */
async function rebuild(rows: number) {
  const path = join(dir, `rebuild-${rows}.duckdb`);
  await load(path, rows, true);
  const before = mb(path), { instance, c } = await open(":memory:");
  try {
    await c.run(`ATTACH '${path}' AS team`);
    const started = performance.now(), copied = await dropEventsPrimaryKey(c, "team");
    const ms = performance.now() - started;
    await c.run("CHECKPOINT team");
    return { rows: copied, ms: Math.round(ms), fileBeforeMB: before, fileAfterMB: mb(path), primaryKeysAfter: await scalar(c, "SELECT count(*) FROM duckdb_constraints() WHERE database_name='team' AND table_name='events' AND constraint_type='PRIMARY KEY'") };
  } finally { c.closeSync(); instance.closeSync(); }
}

/** Per-row timezone() against inlined offsets, over one year of New York time. */
async function buckets(rows: number) {
  const path = join(dir, "buckets.duckdb"), timezone = "America/New_York";
  const end = Date.UTC(2026, 10, 1), start = end - 365 * 86_400_000;
  const { instance, c } = await open(path);
  try {
    await c.run(`CREATE TABLE events AS SELECT 'site'||(i%2) site_id, ${start}::BIGINT + (hash(i)%${365 * 86_400_000})::BIGINT received_at, md5((i%200000)::VARCHAR) visitor_id FROM range(${rows}) t(i)`);
    const icu = "timezone('America/New_York', to_timestamp(received_at/1000.0))";
    const time = async (sql: string) => { await c.run(sql); const runs = []; for (let i = 0; i < 3; i++) { const t = performance.now(); await c.run(sql); runs.push(performance.now() - t); } return Math.round(median(runs)); };
    const result: Record<string, unknown> = { rows, timezone };
    const bucketOnly = (local: string) => `SELECT strftime(date_trunc('day',${local}),'%Y-%m-%d') k,count(*) FROM events GROUP BY k`;
    result.bucketOnlyMs = { timezone: await time(bucketOnly(icu)), inlinedOffsets: await time(bucketOnly(localTimestampSQL("received_at", start, end, timezone))) };
    for (const days of [30, 365]) {
      const from = end - days * 86_400_000;
      const series = (local: string) => `SELECT strftime(date_trunc('day',${local}),'%Y-%m-%d') k,count(*),count(DISTINCT visitor_id) FROM events WHERE site_id='site0' AND received_at>=${from} AND received_at<${end} GROUP BY k ORDER BY k`;
      const a = (await c.runAndReadAll(series(icu))).getRowsJson(), b = (await c.runAndReadAll(series(localTimestampSQL("received_at", from, end, timezone)))).getRowsJson();
      result[`dailySeries${days}dMs`] = { timezone: await time(series(icu)), inlinedOffsets: await time(series(localTimestampSQL("received_at", from, end, timezone))), identical: JSON.stringify(a) === JSON.stringify(b) };
    }
    return result;
  } finally { c.closeSync(); instance.closeSync(); }
}

try {
  const result = {
    createdAt: new Date().toISOString(), duckdb: "1.5.6", memoryLimit: memory, threads: 1,
    host: `${process.platform} ${process.arch}`, bun: Bun.version,
    writes: [await writes(1_000_000, true), await writes(1_000_000, false), await writes(3_000_000, true), await writes(3_000_000, false)],
    rebuild: await rebuild(3_000_000),
    buckets: await buckets(3_000_000),
  };
  console.log(JSON.stringify(result, null, 2));
  if (out) writeFileSync(out, JSON.stringify(result, null, 2) + "\n");
} finally { rmSync(dir, { recursive: true, force: true }); }
