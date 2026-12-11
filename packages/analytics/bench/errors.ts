/**
 * Isolated JavaScript error report benchmark. Synthetic data only, temporary directory, no network.
 *
 *   bun packages/analytics/bench/errors.ts [pageLoadsPerDay=20000] [days=28] [errorRate=0.05] [issues=500]
 *
 * Every page load stores one pageview and one engagement event; errorRate of the loads also store
 * one "JavaScript Error" event, spread over `issues` fingerprints with a long tail (a few
 * fingerprints produce most errors), 6 releases and a few browsers. The report has to find those
 * events among ordinary ones. Queries run through AnalyticsStore with the production limits
 * (one thread, DUCKDB_MEMORY_LIMIT or 256MB), each timed as the median of five runs after one warm-up.
 */
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DuckDBInstance } from "@duckdb/node-api";
import { AnalyticsStore } from "@evumi/analytics";
import type { Receipt, ReportRequest } from "@evumi/shared";

const perDay = Number(process.argv[2] || 20000), days = Number(process.argv[3] || 28), errorRate = Number(process.argv[4] || 0.05), issueCount = Number(process.argv[5] || 500);
const tz = "America/New_York", teamId = "team-errors", siteId = "site-errors", dayMs = 86_400_000;
const end = Math.floor(Date.now() / dayMs) * dayMs, start = end - days * dayMs;
const dir = mkdtempSync(join(tmpdir(), "evumi-errors-bench-"));
const options = { memoryLimit: process.env.DUCKDB_MEMORY_LIMIT || "256MB", threads: 1, maxAttached: 4 };
const alias = `t_${createHash("sha256").update(teamId).digest("hex")}`;

async function seed() {
  let store = await AnalyticsStore.open(dir, options);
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
  await c.run(`CREATE TEMP TABLE loads AS SELECT i, ${start}::BIGINT + (i * ${Math.floor((end - start) / loads)})::BIGINT AS at,
    '/p/' || CAST(floor(pow(random(), 3) * 2000) AS INTEGER) AS path, random() AS r,
    CAST(floor(pow(random(), 4) * ${issueCount}) AS INTEGER) AS issue FROM range(${loads}) t(i)`);
  await c.run(`INSERT INTO sessions BY NAME SELECT 'ses-'||l.i AS id, '${siteId}' AS site_id, 'vis-'||(l.i % ${Math.max(1, Math.floor(loads * 0.6))}) AS visitor_id,
    'vis-'||(l.i % ${Math.max(1, Math.floor(loads * 0.6))}) AS latest_visitor_id, l.at AS started_at, l.at+2400 AS last_at, l.at+2400 AS last_behavior_at,
    1 AS pageviews, 2 AS events, true AS is_bounce, l.path AS entry_page, l.path AS exit_page, '' AS "source" FROM loads l`);
  // k: 0 pageview, 1 engagement, 2 error (only for errorRate of the loads).
  await c.run(`INSERT INTO events BY NAME SELECT 'e-'||l.i||'-'||k AS id, '${siteId}' AS site_id, l.at + k*400 AS received_at, k::BIGINT AS "sequence",
    'vis-'||(l.i % ${Math.max(1, Math.floor(loads * 0.6))}) AS visitor_id, 'ses-'||l.i AS session_id,
    CASE k WHEN 0 THEN 'pageview' WHEN 1 THEN 'engagement' ELSE 'JavaScript Error' END AS "name", 'example.com' AS hostname, l.path AS pathname,
    CASE WHEN k = 2 THEN json_object('fingerprint', substr(md5('issue'||l.issue), 1, 16), 'type', (['TypeError','RangeError','ReferenceError','Error'])[l.issue%4+1],
      'message', 'Cannot read properties of undefined (reading ''field' || (l.issue % 40) || ''')', 'origin', (['own','own','own','third-party','inline'])[l.issue%5+1],
      'source', 'window', 'release', '1.' || (l.i % 6), 'stack', 'handler /assets/app.[hash].js:' || (l.issue+1) || ':' || (l.issue%90+1) || E'\\nrun /assets/app.[hash].js:12:3')
    ELSE '{}'::JSON END AS props,
    (k = 0) AS interactive, '' AS referrer, '' AS "source", '' AS utm_source, '' AS utm_medium, '' AS utm_campaign, '' AS utm_content, '' AS utm_term,
    (['Chrome','Safari','Firefox','Edge'])[l.i%4+1] AS browser, (['Mac','Windows','iOS','Android','Linux'])[l.i%5+1] AS os, (['Desktop','Mobile','Tablet'])[l.i%3+1] AS device,
    (['US','DE','JP','GB','FR','BR','IN','CN','SG','KR'])[l.i%10+1] AS country, 'R'||(l.i%30) AS region, 'City'||(l.i%80) AS city, NULL AS scroll_depth, 0 AS engagement_time
    FROM loads l, range(3) r(k) WHERE k < 2 OR l.r < ${errorRate} ORDER BY received_at`);
  await c.run("CHECKPOINT");
  c.closeSync(); instance.closeSync();
  return AnalyticsStore.open(dir, options);
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
async function timed(name: string, run: () => Promise<unknown>) {
  const times: number[] = [];
  try {
    await run();
    for (let i = 0; i < 5; i++) { const t = performance.now(); await run(); times.push(performance.now() - t); }
  } catch (error) {
    console.log(`  ${name.padEnd(46)} failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    return;
  }
  console.log(`  ${name.padEnd(46)} ${median(times).toFixed(0).padStart(6)} ms   (min ${Math.min(...times).toFixed(0)}, max ${Math.max(...times).toFixed(0)})`);
}

const t0 = performance.now();
const store = await seed();
const size = statSync(join(dir, `${alias}.duckdb`)).size;
const full: ReportRequest = { teamId, siteId, start, end, timezone: tz };
const first = await store.errors(full, {}) as { summary: { occurrences: number; issues: number }; issues: { fingerprint: string }[] };
console.log(`${perDay} page loads/day × ${days} days: ${(perDay * days * 2).toLocaleString("en")} ordinary events, ${first.summary.occurrences.toLocaleString("en")} errors in ${first.summary.issues} issues, ${(size / 1024 ** 2).toFixed(0)} MB file, ready in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
console.log(`DuckDB ${options.memoryLimit}, 1 thread; ${process.platform} ${process.arch}; Bun ${Bun.version}`);
const top = first.issues[0]!.fingerprint;
console.log(`\nErrors report, ${days} days`);
await timed("issue list (25 by occurrences)", () => store.errors(full, {}));
await timed("issue list sorted by last seen, page 3", () => store.errors(full, { sort: "lastSeen", limit: 25, offset: 50 }));
await timed("issue list, search", () => store.errors(full, { search: "field1" }));
await timed("issue list, release + origin filter", () => store.errors(full, { release: "1.2", origin: "own" }));
await timed("issue list, device filter", () => store.errors({ ...full, filters: [{ dimension: "device", operator: "is", values: ["Mobile"] }] }, {}));
await timed("issue list, page filter", () => store.errors({ ...full, filters: [{ dimension: "page", operator: "is", values: ["/p/1"] }] }, {}));
await timed("issue detail (top issue)", () => store.errorIssue(full, top));
console.log("\nErrors report, last day");
await timed("issue list", () => store.errors({ ...full, start: end - dayMs }, {}));
console.log(`  process RSS after the reports: ${(process.memoryUsage().rss / 1024 ** 2).toFixed(0)} MB`);
let serial = 0;
console.log(`\nExisting reports on the same data, ${days} days (for scale)`);
await timed("overview card (daily series)", () => store.overviewCard({ ...full, end: end - ++serial, interval: "day" }));
await timed("pages breakdown (visitors)", () => store.breakdown({ ...full, end: end - ++serial }, "page", 9));
await store.close();
rmSync(dir, { recursive: true, force: true });
