/**
 * Isolated report-latency benchmark. Synthetic data only, temporary directory, no network.
 *
 *   bun packages/analytics/bench/report-latency.ts [eventsPerDay=4000] [days=90]
 *
 * Splits every analytics operation into serial-queue wait and execution, and
 * records SQL statement timings inside the analytics process.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DuckDBInstance } from "@duckdb/node-api";
import { AnalyticsStore } from "@evumi/analytics";
import type { GoalDefinition, Receipt, ReportRequest } from "@evumi/shared";

const perDay = Number(process.argv[2] || 4000), days = Number(process.argv[3] || 90);
const tz = "Asia/Shanghai", teams = ["team-a", "team-b"], sites = { "team-a": "site-a", "team-b": "site-b" } as Record<string, string>;
const now = Date.now(), dayMs = 86400000;
const todayStart = (() => { const d = new Date(now + 8 * 3600000); d.setUTCHours(0, 0, 0, 0); return d.getTime() - 8 * 3600000; })();
const dir = mkdtempSync(join(tmpdir(), "evumi-latency-"));
const options = { memoryLimit: process.env.DUCKDB_MEMORY_LIMIT || "128MB", threads: 1, maxAttached: 4 };
const alias = (id: string) => `t_${createHash("sha256").update(id).digest("hex")}`;

function receipt(teamId: string, overrides: Partial<Receipt> = {}): Receipt {
  return { id: crypto.randomUUID(), sequence: "1", receivedAt: now - 60000, teamId, siteId: sites[teamId]!, visitorId: crypto.randomUUID(),
    previousVisitorId: "p", name: "pageview", hostname: "example.com", pathname: "/", referrer: "", source: "", props: {},
    interactive: true, scrollDepth: null, engagementTime: 0, trackerVersion: 1, utmSource: "", utmMedium: "", utmCampaign: "",
    utmContent: "", utmTerm: "", browser: "Chrome", os: "Mac", device: "Desktop", country: "CN", revenue: null, ...overrides } as Receipt;
}

async function seed() {
  let store = await AnalyticsStore.open(dir, options);
  for (const teamId of teams) await store.ingest({ id: crypto.randomUUID(), teamId, events: [receipt(teamId)] });
  await store.close();
  const sessionsPerDay = Math.ceil(perDay / 4);
  for (const teamId of teams) {
    const instance = await DuckDBInstance.create(join(dir, `${alias(teamId)}.duckdb`), { threads: "4" });
    const c = await instance.connect();
    const site = sites[teamId]!, start = todayStart - (days - 1) * dayMs;
    // Sessions are spread over whole days up to now; each has 3 pageviews and 1 engagement event.
    await c.run(`CREATE TEMP TABLE s AS SELECT i, 'ses-'||i id, 'vis-'||(i % ${Math.max(1, Math.floor(sessionsPerDay * days * 0.7))}) visitor,
      ${start}::BIGINT + (i * ${Math.floor((now - start) / (sessionsPerDay * days))})::BIGINT started
      FROM range(${sessionsPerDay * days}) t(i)`);
    await c.run(`INSERT INTO sessions BY NAME SELECT id, '${site}' site_id, visitor visitor_id, visitor latest_visitor_id, started started_at,
      started+90000 last_at, started+90000 last_behavior_at, 3 pageviews, 4 events, (i%3=0) is_bounce,
      '/p/'||(i%40) entry_page, '/p/'||(i%37) exit_page, (['','google','bing','twitter.com','news.ycombinator.com'])[i%5+1] AS "source" FROM s`);
    await c.run(`INSERT INTO events BY NAME SELECT 'e-'||s.i||'-'||k id, '${site}' site_id, s.started+k*30000 received_at, k::BIGINT AS "sequence",
      s.visitor visitor_id, s.id session_id, CASE WHEN k=3 THEN 'engagement' WHEN k=2 AND s.i%7=0 THEN 'Signup' ELSE 'pageview' END AS "name",
      'example.com' hostname, '/p/'||((s.i+k)%60) pathname, '{}'::JSON props, true interactive, '' referrer,
      (['','google','bing','twitter.com','news.ycombinator.com'])[s.i%5+1] AS "source", '' utm_source, '' utm_medium, (['','spring',''])[s.i%3+1] utm_campaign,
      '' utm_content, '' utm_term, (['Chrome','Safari','Firefox','Edge'])[s.i%4+1] browser, (['Mac','Windows','iOS','Android','Linux'])[s.i%5+1] os,
      (['Desktop','Mobile','Tablet'])[s.i%3+1] device, (['CN','US','JP','DE','GB','FR','SG','KR','IN','BR'])[s.i%10+1] country,
      'R'||(s.i%30) region, 'City'||(s.i%80) city, 10.0+(s.i%80) latitude, 100.0+(s.i%80) longitude, NULL scroll_depth, 1000 engagement_time
      FROM s, range(4) r(k) ORDER BY received_at`);
    c.closeSync(); instance.closeSync();
  }
  store = await AnalyticsStore.open(dir, options);
  return store;
}

type Op = { name: string; run: () => Promise<unknown> };
type Timing = { name: string; wait: number; exec: number; total: number; sql: number; statements: number };
const log: { op: string; sql: string; ms: number }[] = [];
let currentOp = "";
function instrument(store: AnalyticsStore) {
  const s = store as unknown as { serial: <T>(fn: () => Promise<T>, kind?: string) => Promise<T>; connection: { runAndReadAll: (...a: unknown[]) => Promise<unknown> } };
  const serial = s.serial.bind(store), conn = s.connection, run = conn.runAndReadAll.bind(conn);
  conn.runAndReadAll = async (...args: unknown[]) => {
    const t = performance.now();
    try { return await run(...args); }
    finally { log.push({ op: currentOp, sql: String(args[0]).replace(/\s+/g, " ").slice(0, 90), ms: performance.now() - t }); }
  };
  const queued = new Map<Promise<unknown>, { enqueued: number; started?: number; ended?: number }>();
  return (name: string, op: () => Promise<unknown>): Promise<Timing> => {
    const enqueued = performance.now();
    let started = 0, ended = 0, before = 0;
    const original = s.serial;
    s.serial = <T>(fn: () => Promise<T>, kind?: string) => serial(async () => {
      started = performance.now(); currentOp = name; before = log.length;
      try { return await fn(); } finally { ended = performance.now(); }
    }, kind);
    const promise = op();
    s.serial = original;
    void queued;
    return promise.then(() => {
      const mine = log.slice(before).filter(l => l.op === name);
      return { name, wait: started - enqueued, exec: ended - started, total: performance.now() - enqueued, sql: mine.reduce((a, l) => a + l.ms, 0), statements: mine.length };
    });
  };
}

const goals: GoalDefinition[] = [{ id: "g1", name: "Signup", kind: "event", value: "Signup" }, { id: "g2", name: "Pricing", kind: "page", value: "/p/7" }];
let pageSerial = 0;
/** Each page load gets its own cutoff, as the dashboard advances `end` on every refresh. */
function pageOps(store: AnalyticsStore, scope: ReportRequest): Op[] {
  const q = { ...scope, end: scope.end - ++pageSerial };
  return [
    { name: "overview-card", run: () => store.overviewCard(q) },
    { name: "current-visitors", run: () => store.currentVisitors({ ...q, start: now - 300000, end: now, includeImported: false, interval: "minute" }) },
    { name: "sources", run: () => store.breakdown(q, "source", 9) },
    { name: "pages", run: () => store.breakdown(q, "page", 9) },
    { name: "countries(map)", run: () => store.breakdown(q, "country", 250) },
    { name: "browsers", run: () => store.breakdown(q, "browser", 9) },
    { name: "events", run: () => store.breakdown(q, "event", 20) },
    { name: "goals", run: () => store.goals(q, goals) },
  ];
}
const fmt = (n: number) => n.toFixed(1).padStart(8);
function table(title: string, rows: Timing[], page?: number) {
  console.log(`\n${title}`);
  console.log("  op                 wait(ms)  exec(ms)  total(ms) sql(ms) stmts");
  for (const r of rows) console.log(`  ${r.name.padEnd(17)}${fmt(r.wait)}  ${fmt(r.exec)}  ${fmt(r.total)} ${fmt(r.sql)} ${String(r.statements).padStart(4)}`);
  if (page !== undefined) console.log(`  page complete: ${page.toFixed(1)} ms`);
}

async function main() {
  const t0 = performance.now();
  const store = await seed();
  console.log(`seeded ${perDay}/day × ${days} days × ${teams.length} teams in ${((performance.now() - t0) / 1000).toFixed(1)} s; DuckDB ${options.memoryLimit}, 1 thread`);
  const timed = instrument(store);
  const scopes: Record<string, ReportRequest> = {
    today: { teamId: "team-a", siteId: "site-a", start: todayStart, end: now, timezone: tz, interval: "hour" },
    "28d": { teamId: "team-a", siteId: "site-a", start: todayStart - 27 * dayMs, end: now, timezone: tz, interval: "day" },
  };
  for (const [label, q] of Object.entries(scopes)) {
    for (const op of pageOps(store, q)) await op.run(); // warm buffer pool
    for (let round = 1; round <= 2; round++) {
      const seq: Timing[] = [];
      for (const op of pageOps(store, q)) seq.push(await timed(op.name, op.run));
      table(`[${label}] sequential round ${round}`, seq);
    }
    for (let round = 1; round <= 2; round++) {
      const start = performance.now();
      const burst = await Promise.all(pageOps(store, q).map(op => timed(op.name, op.run)));
      table(`[${label}] concurrent page burst round ${round}`, burst.sort((a, b) => a.total - b.total), performance.now() - start);
    }
  }
  // Statement breakdown for one page burst on the 28-day scope.
  log.length = 0;
  await Promise.all(pageOps(store, scopes["28d"]!).map(op => timed(op.name, op.run)));
  const byKind = new Map<string, { n: number; ms: number }>();
  for (const l of log) {
    const kind = l.sql.includes("min(received_at) FILTER") ? "all-time first/last event scan"
      : l.sql.includes("'all' group_key") ? "totals (denominator)"
      : l.sql.includes("import_manifests") ? "import metadata"
      : l.sql.includes("WITH local AS") ? "day bounds"
      : l.sql.startsWith("SELECT *,100.0*") ? "breakdown dimension aggregate"
      : l.sql.includes("strftime(") || l.sql.includes("ASOF JOIN") ? "time series"
      : l.sql.includes("WITH rules AS") ? "goal conversions"
      : l.sql.includes("count(DISTINCT e.visitor_id) AS visitors") ? "current visitors"
      : l.sql.includes("arg_max(country") ? "city locations" : "other: " + l.sql.slice(0, 40);
    const v = byKind.get(kind) || { n: 0, ms: 0 }; v.n++; v.ms += l.ms; byKind.set(kind, v);
  }
  console.log("\n[28d] SQL time by statement kind for one page");
  for (const [k, v] of [...byKind].sort((a, b) => b[1].ms - a[1].ms)) console.log(`  ${k.padEnd(34)} n=${String(v.n).padStart(2)} ${fmt(v.ms)} ms`);

  // Cancellation: a user opens site A's page, then switches to site B immediately.
  const qA = scopes["28d"]!, qB = { ...qA, teamId: "team-b", siteId: "site-b" };
  const switchStart = performance.now();
  const abandoned = pageOps(store, qA).map(op => timed(op.name, op.run));
  const b = await Promise.all(pageOps(store, qB).map(op => timed("B:" + op.name, op.run)));
  const bDone = performance.now() - switchStart;
  await Promise.all(abandoned);
  table("[28d] site switch without cancellation: B page while abandoned A requests still queued", b.sort((x, y) => x.total - y.total), bDone);

  // Same switch, but the browser aborts A's requests (TanStack Query cancels on key change/unmount).
  const controller = new AbortController();
  const cancelStart = performance.now();
  const aborted = pageOps(store, qA).map(op => store.withSignal(controller.signal, () => timed(op.name, op.run)).then(() => "done", e => String(e?.status ?? e)));
  await Bun.sleep(5); controller.abort();
  const bc = await Promise.all(pageOps(store, qB).map(op => timed("B:" + op.name, op.run)));
  const bcDone = performance.now() - cancelStart;
  const outcomes = await Promise.all(aborted);
  table("[28d] site switch with cancellation: A aborted 5 ms after start", bc.sort((x, y) => x.total - y.total), bcDone);
  console.log(`  A outcomes: ${outcomes.join(", ")}`);

  // Continuous collection: a 64-event batch every 100 ms during a page burst.
  let ingesting = true, batches = 0;
  const ingestLoop = (async () => {
    while (ingesting) {
      await store.ingest({ id: crypto.randomUUID(), teamId: "team-a", events: Array.from({ length: 64 }, () => receipt("team-a", { receivedAt: Date.now() })) });
      batches++;
      await Bun.sleep(100);
    }
  })();
  await Bun.sleep(300);
  const ingestStart = performance.now();
  const withIngest = await Promise.all(pageOps(store, qA).map(op => timed(op.name, op.run)));
  table(`[28d] page burst with continuous ingestion`, withIngest.sort((x, y) => x.total - y.total), performance.now() - ingestStart);
  ingesting = false; await ingestLoop;
  console.log(`  ingested ${batches} batches during the run`);
  await store.close();
  rmSync(dir, { recursive: true, force: true });
}
await main();
