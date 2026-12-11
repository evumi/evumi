/**
 * Isolated Web Vitals report benchmark. Synthetic data only, temporary directory, no network.
 *
 *   bun packages/analytics/bench/web-vitals.ts [pageLoadsPerDay=20000] [days=28] [pages=2000]
 *
 * Every page load stores one pageview, one engagement event and the five Web Vitals samples,
 * so the report has to find its samples among ordinary events. Queries run through
 * AnalyticsStore with the production limits (one thread, DUCKDB_MEMORY_LIMIT or 256MB),
 * each timed as the median of five runs after one warm-up. The script also checks every
 * reported p75 against DuckDB's exact quantile over the same rows.
 *
 * Seeding runs in this process and inflates its memory. For the memory of the reports alone,
 * set EVUMI_BENCH_DIR to an empty directory, run once to seed it, and run again: the second
 * run only opens the store. The directory is then kept; remove it yourself.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DuckDBInstance } from "@duckdb/node-api";
import { AnalyticsStore } from "@evumi/analytics";
import { webVitalNames, type Receipt, type ReportRequest } from "@evumi/shared";

const perDay = Number(process.argv[2] || 20000), days = Number(process.argv[3] || 28), pages = Number(process.argv[4] || 2000);
const tz = "America/New_York", teamId = "team-vitals", siteId = "site-vitals", dayMs = 86_400_000;
const end = Math.floor(Date.now() / dayMs) * dayMs, start = end - days * dayMs;
const kept = process.env.EVUMI_BENCH_DIR;
if (kept) mkdirSync(kept, { recursive: true });
const dir = kept || mkdtempSync(join(tmpdir(), "evumi-vitals-bench-"));
const options = { memoryLimit: process.env.DUCKDB_MEMORY_LIMIT || "256MB", threads: 1, maxAttached: 4 };
const alias = `t_${createHash("sha256").update(teamId).digest("hex")}`;

async function seed() {
  if (existsSync(join(dir, `${alias}.duckdb`))) return AnalyticsStore.open(dir, options);
  let store = await AnalyticsStore.open(dir, options);
  // One real receipt creates the team catalog with the production schema.
  await store.ingest({ id: crypto.randomUUID(), teamId, events: [{
    id: crypto.randomUUID(), sequence: "1", receivedAt: start - dayMs, teamId, siteId, visitorId: "seed", previousVisitorId: "p", name: "pageview",
    hostname: "example.com", pathname: "/", referrer: "", source: "", props: {}, interactive: true, scrollDepth: null, engagementTime: 0, trackerVersion: 1,
    utmSource: "", utmMedium: "", utmCampaign: "", utmContent: "", utmTerm: "", browser: "Chrome", os: "Mac", device: "Desktop", country: "US", revenue: null,
  } as Receipt] });
  await store.close();
  const instance = await DuckDBInstance.create(join(dir, `${alias}.duckdb`), { threads: "4" });
  const c = await instance.connect();
  const loads = perDay * days;
  await c.run("SELECT setseed(0.42)");
  // A skewed page popularity: a few busy pages and a long tail, like real sites.
  await c.run(`CREATE TEMP TABLE loads AS SELECT i, ${start}::BIGINT + (i * ${Math.floor((end - start) / loads)})::BIGINT AS at,
    '/p/' || CAST(floor(pow(random(), 3) * ${pages}) AS INTEGER) AS path,
    (random()+random()+random()+random()-2)*1.732 AS z1, (random()+random()+random()+random()-2)*1.732 AS z2,
    (random()+random()+random()+random()-2)*1.732 AS z3, random() AS r FROM range(${loads}) t(i)`);
  await c.run(`INSERT INTO sessions BY NAME SELECT 'ses-'||l.i AS id, '${siteId}' AS site_id, 'vis-'||(l.i % ${Math.max(1, Math.floor(loads * 0.6))}) AS visitor_id,
    'vis-'||(l.i % ${Math.max(1, Math.floor(loads * 0.6))}) AS latest_visitor_id, l.at AS started_at, l.at+2400 AS last_at, l.at+2400 AS last_behavior_at,
    1 AS pageviews, 7 AS events, true AS is_bounce, l.path AS entry_page, l.path AS exit_page, (['','google','bing','twitter.com'])[l.i%4+1] AS "source" FROM loads l`);
  // k: 0 pageview, 1-5 the five samples, 6 engagement. Values are stored as strings, as the collector stores them.
  await c.run(`INSERT INTO events BY NAME SELECT 'e-'||l.i||'-'||k AS id, '${siteId}' AS site_id, l.at + k*400 AS received_at, k::BIGINT AS "sequence",
    'vis-'||(l.i % ${Math.max(1, Math.floor(loads * 0.6))}) AS visitor_id, 'ses-'||l.i AS session_id,
    CASE k WHEN 0 THEN 'pageview' WHEN 6 THEN 'engagement' ELSE 'Web Vitals' END AS "name", 'example.com' AS hostname, l.path AS pathname,
    CASE WHEN k BETWEEN 1 AND 5 THEN json_object('metric', (['LCP','CLS','INP','TTFB','FCP'])[k],
      'value', CASE k WHEN 1 THEN CAST(CAST(round(exp(7.6 + 0.5*l.z1 + (l.i % 3)*0.15)) AS BIGINT) AS VARCHAR)
        WHEN 2 THEN CAST(round(abs(l.z2) * 0.08, 4) AS VARCHAR)
        WHEN 3 THEN CAST(CAST(round(exp(4.8 + 0.8*l.z3)) AS BIGINT) AS VARCHAR)
        WHEN 4 THEN CAST(CAST(round(exp(5.8 + 0.7*l.z2)) AS BIGINT) AS VARCHAR)
        ELSE CAST(CAST(round(exp(7.2 + 0.5*l.z1)) AS BIGINT) AS VARCHAR) END,
      'rating', 'good', 'path', l.path)
    ELSE '{}'::JSON END AS props,
    (k = 0) AS interactive, '' AS referrer, (['','google','bing','twitter.com'])[l.i%4+1] AS "source", '' AS utm_source, '' AS utm_medium,
    '' AS utm_campaign, '' AS utm_content, '' AS utm_term, (['Chrome','Safari','Firefox','Edge'])[l.i%4+1] AS browser,
    (['Mac','Windows','iOS','Android','Linux'])[l.i%5+1] AS os, (['Desktop','Mobile','Tablet'])[l.i%3+1] AS device,
    (['US','DE','JP','GB','FR','BR','IN','CN','SG','KR'])[l.i%10+1] AS country, 'R'||(l.i%30) AS region, 'City'||(l.i%80) AS city,
    NULL AS scroll_depth, 0 AS engagement_time
    FROM loads l, range(7) r(k) ORDER BY received_at`);
  await c.run("CHECKPOINT");
  c.closeSync(); instance.closeSync();
  store = await AnalyticsStore.open(dir, options);
  return store;
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
async function timed(name: string, run: () => Promise<unknown>) {
  const times: number[] = [];
  try {
    await run();
    for (let i = 0; i < 5; i++) { const t = performance.now(); await run(); times.push(performance.now() - t); }
  } catch (error) {
    // The store interrupts a report after 15 seconds; that is a result, not a crash.
    console.log(`  ${name.padEnd(46)} failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    return;
  }
  console.log(`  ${name.padEnd(46)} ${median(times).toFixed(0).padStart(6)} ms   (min ${Math.min(...times).toFixed(0)}, max ${Math.max(...times).toFixed(0)})`);
}

async function main() {
  const t0 = performance.now();
  const store = await seed();
  const size = statSync(join(dir, `${alias}.duckdb`)).size;
  console.log(`${perDay} page loads/day × ${days} days: ${(perDay * days * 7).toLocaleString("en")} events, ${(perDay * days * 5).toLocaleString("en")} Web Vitals samples, ${pages} pages, ${(size / 1024 ** 2).toFixed(0)} MB file, ready in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  console.log(`DuckDB ${options.memoryLimit}, 1 thread; ${process.platform} ${process.arch}; Bun ${Bun.version}`);
  const full: ReportRequest = { teamId, siteId, start, end, timezone: tz };
  const day: ReportRequest = { ...full, start: end - dayMs };
  const mobile: ReportRequest = { ...full, filters: [{ dimension: "device", operator: "is", values: ["Mobile"] }] };
  const rank = (q: ReportRequest, input: Record<string, unknown>) => store.webVitalsBreakdown(q, input);
  console.log(`\nWeb Vitals report, ${days} days`);
  await timed("totals (5 metrics, no trend)", () => store.webVitals(full));
  await timed("totals + daily p75 trend", () => store.webVitals({ ...full, interval: "day" }));
  await timed("totals + daily trend, device filter", () => store.webVitals({ ...mobile, interval: "day" }));
  await timed("pages ranked by LCP p75", () => rank(full, { dimension: "page", metric: "LCP" }));
  await timed("pages ranked by LCP samples", () => rank(full, { dimension: "page", metric: "LCP", sort: "samples" }));
  await timed("pages ranked by CLS p75, search", () => rank(full, { dimension: "page", metric: "CLS", search: "/p/1" }));
  await timed("devices ranked by INP p75", () => rank(full, { dimension: "device", metric: "INP" }));
  await timed("countries ranked by TTFB p75", () => rank(full, { dimension: "country", metric: "TTFB" }));
  console.log("\nWeb Vitals report, last day");
  await timed("totals + hourly p75 trend", () => store.webVitals({ ...day, interval: "hour" }));
  await timed("pages ranked by LCP p75", () => rank(day, { dimension: "page", metric: "LCP" }));
  console.log(`  process RSS after the Web Vitals reports: ${(process.memoryUsage().rss / 1024 ** 2).toFixed(0)} MB`);
  console.log(`\nExisting reports on the same data, ${days} days (for scale)`);
  // These reports reuse totals for an identical scope, so every run gets its own cutoff.
  let serial = 0;
  await timed("overview card (daily series)", () => store.overviewCard({ ...full, end: end - ++serial, interval: "day" }));
  await timed("pages breakdown (visitors)", () => store.breakdown({ ...full, end: end - ++serial }, "page", 9));

  // Accuracy and memory against the holistic aggregate this report avoids.
  const connection = (store as unknown as { connection: { runAndReadAll: (sql: string, values?: unknown[]) => Promise<{ getRowObjectsJson: () => Record<string, unknown>[] }> } }).connection;
  const memory = async () => Number((await connection.runAndReadAll("SELECT sum(memory_usage_bytes)::BIGINT AS b FROM duckdb_memory()")).getRowObjectsJson()[0]!.b) / 1024 ** 2;
  const report = await store.webVitals(full);
  const exactSQL = `SELECT json_extract_string(props,'$.metric') AS metric, quantile_disc(CAST(json_extract_string(props,'$.value') AS DOUBLE), 0.75) AS p
    FROM ${alias}.events WHERE site_id=? AND received_at>=? AND received_at<? AND name='Web Vitals' GROUP BY 1`;
  const t = performance.now();
  let exact: Record<string, unknown>[] = [], exactError = "";
  try { exact = (await connection.runAndReadAll(exactSQL, [siteId, BigInt(start), BigInt(end)])).getRowObjectsJson(); }
  catch (error) { exactError = error instanceof Error ? error.message.split("\n")[0]! : String(error); }
  const exactMs = performance.now() - t;
  console.log("\np75 against DuckDB's exact quantile_disc");
  if (exactError) console.log(`  exact quantile failed at ${options.memoryLimit}: ${exactError}`);
  let worst = 0;
  for (const metric of webVitalNames) {
    const ours = report.metrics.find((m) => m.metric === metric)!, reference = Number(exact.find((r) => r.metric === metric)?.p);
    if (!Number.isFinite(reference) || ours.p75 === null) continue;
    const error = (ours.p75 - reference) / reference;
    if (error < 0 || error > 0.01) throw new Error(`${metric}: p75 ${ours.p75} is outside [exact, exact + 1%] of ${reference}`);
    worst = Math.max(worst, error);
    console.log(`  ${metric.padEnd(5)} report ${String(ours.p75).padStart(8)}   exact ${String(reference).padStart(8)}   samples ${ours.samples.toLocaleString("en")}`);
  }
  if (!exactError) console.log(`  largest difference ${(worst * 100).toFixed(2)}% (never below the exact value); exact holistic query took ${exactMs.toFixed(0)} ms`);
  console.log(`  DuckDB buffer memory after the run: ${(await memory()).toFixed(0)} MB; process RSS ${(process.memoryUsage().rss / 1024 ** 2).toFixed(0)} MB`);
  await store.close();
  if (!kept) rmSync(dir, { recursive: true, force: true });
}
await main();
