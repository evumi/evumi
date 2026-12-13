/**
 * High-scale (1M / 10M events) ingestion, concurrency, and cold Parquet tiering benchmark.
 * Invoked via `bun run scripts/benchmark.ts scale [--stage=all|1m|10m|http] [--out=path.json]`.
 *
 * Uses isolated temporary directories and an ephemeral Redis 7.4.6 container (never touches shared Redis).
 */
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsStore } from "../packages/analytics/src/index";
import { ControlDatabase } from "../packages/db/src/index";
import { IngestQueue, ingestWorker } from "../packages/queue/src/index";
import { createIngestService, localIngestSource } from "../apps/server/src/services/ingest";
import { createAgentClassifier } from "../apps/server/src/services/ua-classifier";
import type { IngestBatch, Receipt, ReportRequest } from "@evumi/shared";

const flags = Object.fromEntries(
  process.argv
    .slice(2)
    .filter((a) => a.startsWith("--"))
    .map((arg) => arg.replace(/^--/, "").split("=")),
);
const stage = flags.stage || "all";
const outFile = flags.out;
const coalesceEvents = Number(flags.coalesce || 16_384);
const batchEvents = Number(flags.batch || 1_024);

function pct(values: number[], q: number): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.max(0, Math.ceil(s.length * q) - 1))]! * 100) / 100;
}

function dirBytes(dir: string): number {
  let total = 0;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    try {
      const st = statSync(p);
      if (st.isFile() && !name.startsWith("owner.duckdb")) total += st.size;
      else if (st.isDirectory() && name !== "spill") total += dirBytes(p);
    } catch {}
  }
  return total;
}

function rssMB(): number {
  return Math.round((process.memoryUsage.rss() / 1024 / 1024) * 10) / 10;
}

const TEAM_ID = "scale-team-1";
const SITE_ID = "scale-site-1";
const BASE_TIME = Date.UTC(2026, 10, 15, 12, 0, 0);
const DAY_MS = 86_400_000;

function makeReceipt(i: number, ts: number, visitorCardinality: number): Receipt {
  const v = i % visitorCardinality;
  const isEng = i % 10 === 9;
  const isCustom = i % 5 === 0 && !isEng;
  return {
    id: `rcpt-${ts}-${i}`,
    sequence: String(i + 1),
    receivedAt: ts,
    teamId: TEAM_ID,
    siteId: SITE_ID,
    visitorId: `vis_${v.toString(36)}`,
    previousVisitorId: `pvis_${v.toString(36)}`,
    name: isEng ? "engagement" : isCustom ? "Signup" : "pageview",
    hostname: "bench.evumi.test",
    pathname: `/pages/${i % 200}`,
    referrer: "https://www.google.com/",
    source: "Google",
    props: { plan: i % 2 ? "free" : "pro" },
    interactive: !isEng,
    scrollDepth: isEng ? 75 : null,
    engagementTime: isEng ? 5000 : 0,
    trackerVersion: 1,
    utmSource: "benchmark",
    utmMedium: "cpc",
    utmCampaign: "q4",
    utmContent: "",
    utmTerm: "",
    browser: "Chrome",
    os: "Mac",
    device: "Desktop",
    country: "US",
    region: "California",
    regionCode: "CA",
    city: "San Francisco",
    cityGeonameId: 5391959,
    latitude: 37.7749,
    longitude: -122.4194,
    browserVersion: "130.0",
    osVersion: "15.0",
    revenue: isCustom ? { amount: "19.990", currency: "USD" } : null,
  };
}

/** 1. Full 1,000,000-event sustained ingestion into AnalyticsStore (coalesced transactions + DuckDBAppender + hot caches). */
async function benchIngest1M() {
  const dir = mkdtempSync(join(tmpdir(), "evumi-scale-1m-"));
  try {
    const store = await AnalyticsStore.open(dir, {
      memoryLimit: "4GB",
      threads: 8,
      maxAttached: 8,
      checkpointThreshold: "512MB",
      dedupCacheBytes: 64 * 1024 * 1024,
      sessionCacheMax: 200_000,
    });
    const totalTarget = 1_000_000;
    const subBatchSize = Math.min(batchEvents, 1024);
    const lats: number[] = [];
    let total = 0;
    let txCount = 0;
    let peakRss = rssMB();

    // Pre-generate receipt batches in rolling windows so GC of generator doesn't dominate DuckDB timing.
    const t0 = performance.now();
    while (total < totalTarget) {
      const txEvents = Math.min(coalesceEvents, totalTarget - total);
      const batches: IngestBatch[] = [];
      for (let off = 0; off < txEvents; off += subBatchSize) {
        const len = Math.min(subBatchSize, txEvents - off);
        const events = new Array<Receipt>(len);
        for (let j = 0; j < len; j++) {
          const idx = total + off + j;
          events[j] = makeReceipt(idx, BASE_TIME + Math.floor(idx / 100) * 10, 50_000);
        }
        batches.push({ id: `b-${txCount}-${off}`, teamId: TEAM_ID, events });
      }
      const ts = performance.now();
      await store.ingestMany(batches);
      lats.push(performance.now() - ts);
      total += txEvents;
      txCount++;
      peakRss = Math.max(peakRss, rssMB());
    }
    const elapsedSec = (performance.now() - t0) / 1000;
    const alias = [...(store as any).attached.keys()][0] as string;
    const ck0 = performance.now();
    await (store as any).connection.run(`CHECKPOINT ${alias}`);
    const ckMs = performance.now() - ck0;
    peakRss = Math.max(peakRss, rssMB());

    // Sanity check persisted overview count
    const ov = await store.overview({
      teamId: TEAM_ID,
      siteId: SITE_ID,
      start: BASE_TIME - 60_000,
      end: BASE_TIME + DAY_MS,
      timezone: "UTC",
      interval: "hour",
      includeImported: false,
    });
    await store.close();
    const disk = dirBytes(dir);

    return {
      eventsIngested: total,
      coalesceEvents,
      txCount,
      elapsedSec: Math.round(elapsedSec * 100) / 100,
      eventsPerSec: Math.round(total / elapsedSec),
      txP50Ms: pct(lats, 0.5),
      txP95Ms: pct(lats, 0.95),
      txP99Ms: pct(lats, 0.99),
      checkpointMs: Math.round(ckMs),
      peakRssMB: peakRss,
      diskMB: Math.round((disk / 1024 / 1024) * 100) / 100,
      bytesPerEvent: Math.round((disk / total) * 10) / 10,
      verifiedOverviewEvents: ov.events,
      verifiedVisitors: ov.visitors,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 2. 10,000,000-row database: sustained concurrent writes + interactive reports + Phase 2 cold Parquet tiering. */
async function bench10M() {
  const dir = mkdtempSync(join(tmpdir(), "evumi-scale-10m-"));
  try {
    const store = await AnalyticsStore.open(dir, {
      memoryLimit: "4GB",
      threads: 8,
      maxAttached: 8,
      checkpointThreshold: "512MB",
      dedupCacheBytes: 64 * 1024 * 1024,
      sessionCacheMax: 500_000,
    });
    await store.ingest({
      id: "init",
      teamId: TEAM_ID,
      events: [makeReceipt(0, BASE_TIME - 10 * DAY_MS, 10)],
    });
    const conn = (store as any).connection;
    const alias = [...(store as any).attached.keys()][0] as string;

    // Seed 10,000,000 events across 10 days (1M/day; latest 1M inside the trailing 10 minutes) + 3.33M sessions
    console.error("Seeding 10,000,000 events + 3,333,334 sessions...");
    const totalSeed = 10_000_000;
    const chunk = 1_000_000;
    for (let offset = 0; offset < totalSeed; offset += chunk) {
      const isLast = offset + chunk >= totalSeed;
      const dayIdx = Math.floor(offset / chunk);
      const startTs = isLast ? BASE_TIME - 600_000 : BASE_TIME - (10 - dayIdx) * DAY_MS;
      const spanMs = isLast ? 599_000 : DAY_MS - 1000;
      await conn.run(`
        INSERT INTO ${alias}.events (
          id, site_id, received_at, sequence, visitor_id, session_id, name, hostname, pathname, props, interactive,
          referrer, source, utm_source, utm_medium, utm_campaign, utm_content, utm_term,
          browser, os, device, country, scroll_depth, engagement_time, revenue_amount, revenue_currency,
          region, city, latitude, longitude, region_code, city_geoname_id, browser_version, os_version
        )
        SELECT
          'seed-' || i::VARCHAR,
          '${SITE_ID}',
          ${startTs}::BIGINT + ((i - ${offset}) * ${spanMs} // ${chunk})::BIGINT,
          i::BIGINT,
          'v_' || (i % 300000)::VARCHAR,
          's_' || (i // 3)::VARCHAR,
          CASE WHEN i % 5 = 0 THEN 'Signup' ELSE 'pageview' END,
          'bench.evumi.test',
          '/pages/' || (i % 200)::VARCHAR,
          '{"plan":"pro"}',
          true,
          'https://www.google.com/',
          CASE i % 4 WHEN 0 THEN 'Google' WHEN 1 THEN 'GitHub' WHEN 2 THEN 'Direct' ELSE 'Twitter' END,
          'bench', 'cpc', 'q4', '', '',
          CASE i % 3 WHEN 0 THEN 'Chrome' WHEN 1 THEN 'Safari' ELSE 'Firefox' END,
          CASE i % 3 WHEN 0 THEN 'Mac' WHEN 1 THEN 'Windows' ELSE 'Linux' END,
          CASE i % 2 WHEN 0 THEN 'Desktop' ELSE 'Mobile' END,
          CASE i % 5 WHEN 0 THEN 'US' WHEN 1 THEN 'DE' WHEN 2 THEN 'JP' WHEN 3 THEN 'GB' ELSE 'CN' END,
          NULL, 0, NULL, NULL,
          'CA', 'SF', 37.77, -122.41, 'CA', 5391959, '130.0', '15.0'
        FROM range(${offset + 1}, ${offset + chunk + 1}) t(i)
      `);
    }
    await conn.run(`
      INSERT INTO ${alias}.sessions (
        id, site_id, visitor_id, latest_visitor_id, started_at, last_at, last_behavior_at,
        pageviews, events, is_bounce, entry_page, exit_page, source, attribution
      )
      SELECT
        's_' || i::VARCHAR,
        '${SITE_ID}',
        'v_' || ((i * 3) % 300000)::VARCHAR,
        'v_' || ((i * 3) % 300000)::VARCHAR,
        CASE WHEN i >= 3000000 THEN ${BASE_TIME - 600_000}::BIGINT + ((i - 3000000) * 599000 // 333334)::BIGINT
             ELSE ${BASE_TIME - 10 * DAY_MS}::BIGINT + (i * ${9 * DAY_MS} // 3000000)::BIGINT END,
        CASE WHEN i >= 3000000 THEN ${BASE_TIME - 600_000}::BIGINT + ((i - 3000000) * 599000 // 333334)::BIGINT + 5000
             ELSE ${BASE_TIME - 10 * DAY_MS}::BIGINT + (i * ${9 * DAY_MS} // 3000000)::BIGINT + 5000 END,
        CASE WHEN i >= 3000000 THEN ${BASE_TIME - 600_000}::BIGINT + ((i - 3000000) * 599000 // 333334)::BIGINT + 5000
             ELSE ${BASE_TIME - 10 * DAY_MS}::BIGINT + (i * ${9 * DAY_MS} // 3000000)::BIGINT + 5000 END,
        3, 3, false, '/pages/0', '/pages/1', 'Google', '{"country":"US","browser":"Chrome","os":"Mac","device":"Desktop"}'
      FROM range(0, 3333334) t(i)
    `);
    await conn.run(`CHECKPOINT ${alias}`);
    // Clear caches to simulate a cold analytics restart right on top of the 10M-row DB!
    (store as any).invalidateTeamCache(alias);

    // One warm-up batch triggers post-restart lazy cache hydration
    const warm0 = performance.now();
    await store.ingestMany([
      {
        id: "warm-post-restart",
        teamId: TEAM_ID,
        events: Array.from({ length: 1024 }, (_, j) => makeReceipt(10_000_000 + j, BASE_TIME + 500 + j, 50_000)),
      },
    ]);
    const restartWarmupMs = Math.round(performance.now() - warm0);

    let peakRss = rssMB();
    const req: ReportRequest = {
      teamId: TEAM_ID,
      siteId: SITE_ID,
      start: BASE_TIME - DAY_MS,
      end: BASE_TIME + 600_000,
      timezone: "UTC",
      interval: "hour",
      includeImported: false,
    };

    // Concurrent sustained writes (coalesced 16k batches) + interactive report queries for 15 seconds
    const ingestLats: number[] = [];
    const reportLats: number[] = [];
    let ingestedEvents = 0;
    let reportCount = 0;
    let reportErrors = 0;
    let running = true;
    const testDurationMs = 15_000;
    const t0 = performance.now();

    const writer = (async () => {
      let b = 0;
      const subSize = 1024;
      const chunksPerTx = Math.max(1, Math.floor(coalesceEvents / subSize));
      while (running) {
        const batches: IngestBatch[] = [];
        const baseSeq = 10_010_000 + b * chunksPerTx * subSize;
        for (let c = 0; c < chunksPerTx; c++) {
          const events = new Array<Receipt>(subSize);
          for (let j = 0; j < subSize; j++) {
            const idx = baseSeq + c * subSize + j;
            events[j] = makeReceipt(idx, BASE_TIME + 2000 + b * 200 + Math.floor((c * subSize + j) / 100), 50_000);
          }
          batches.push({ id: `live10m-${b}-${c}`, teamId: TEAM_ID, events });
        }
        const ts = performance.now();
        await store.ingestMany(batches);
        ingestLats.push(performance.now() - ts);
        ingestedEvents += chunksPerTx * subSize;
        b++;
        peakRss = Math.max(peakRss, rssMB());
      }
    })();

    const reader = (async () => {
      const dims = ["page", "source", "country", "browser"] as const;
      let r = 0;
      while (running) {
        const ts = performance.now();
        try {
          if (r % 5 === 0) await store.overview(req);
          else await store.breakdown(req, dims[r % dims.length]!, 9);
          reportLats.push(performance.now() - ts);
          reportCount++;
        } catch (err) {
          reportErrors++;
          console.error(`Report error: ${err instanceof Error ? err.message : String(err)}`);
        }
        r++;
        peakRss = Math.max(peakRss, rssMB());
        await Bun.sleep(50);
      }
    })();

    await Bun.sleep(testDurationMs);
    running = false;
    await Promise.all([writer, reader]);
    const elapsedSec = (performance.now() - t0) / 1000;

    const ck0 = performance.now();
    await conn.run(`CHECKPOINT ${alias}`);
    const postWriteCkMs = Math.round(performance.now() - ck0);
    const hotOnlyDiskBytes = dirBytes(dir);
    const totalRows = totalSeed + 1024 + ingestedEvents;

    // Phase 2: Archive 8 historical days to sorted Zstd Parquet (keeping last 2 days hot)
    const arch0 = performance.now();
    const archiveRes = await store.archiveColdDays(TEAM_ID, { hotRetentionDays: 2, now: BASE_TIME, maxDaysPerRun: 14 });
    const archiveMs = Math.round(performance.now() - arch0);
    const coldStats = await store.coldTierStats(TEAM_ID);

    // Measure report latency across Hot+Cold (10-day range) vs Hot-only (Today)
    const hotColdStart = performance.now();
    const tenDayOv = await store.overview({
      ...req,
      start: BASE_TIME - 10 * DAY_MS,
      end: BASE_TIME + 600_000,
      interval: "day",
    });
    const tenDayReportMs = Math.round(performance.now() - hotColdStart);

    const hotOnlyStart = performance.now();
    await store.overview(req);
    const hotOnlyReportMs = Math.round(performance.now() - hotOnlyStart);

    // Measure O(1) retention pruning of oldest archived day (9-day retention drops Day -10 Parquet file!)
    const prune0 = performance.now();
    const pruned = await store.pruneSiteRetention(TEAM_ID, SITE_ID, 9, BASE_TIME);
    const pruneMs = Math.round(performance.now() - prune0);

    peakRss = Math.max(peakRss, rssMB());
    await store.close();

    return {
      dbRows: totalRows,
      coalesceEvents,
      restartWarmupMs,
      elapsedSec: Math.round(elapsedSec * 100) / 100,
      sustainedEventsPerSec: Math.round(ingestedEvents / elapsedSec),
      ingestedEvents,
      txP50Ms: pct(ingestLats, 0.5),
      txP95Ms: pct(ingestLats, 0.95),
      reportCount,
      reportErrors,
      reportP50Ms: pct(reportLats, 0.5),
      reportP95Ms: pct(reportLats, 0.95),
      postWriteCheckpointMs: postWriteCkMs,
      peakRssMB: peakRss,
      hotOnlyDiskMB: Math.round((hotOnlyDiskBytes / 1024 / 1024) * 100) / 100,
      hotOnlyBytesPerEvent: Math.round((hotOnlyDiskBytes / totalRows) * 10) / 10,
      phase2ColdTier: {
        archivedDays: archiveRes.archivedDays.length,
        archivedEvents: archiveRes.archivedEvents,
        archivedSessions: archiveRes.archivedSessions,
        archiveMs,
        coldParquetMB: Math.round((coldStats.coldBytes / 1024 / 1024) * 100) / 100,
        coldBytesPerEvent: archiveRes.archivedEvents
          ? Math.round((archiveRes.coldBytesWritten / archiveRes.archivedEvents) * 10) / 10
          : 0,
        hotEventsRemaining: coldStats.hotEvents,
        tenDayOverviewMs: tenDayReportMs,
        tenDayOverviewEvents: tenDayOv.events,
        hotOnlyTodayOverviewMs: hotOnlyReportMs,
        o1RetentionPruneMs: pruneMs,
        o1RetentionDeletedEvents: pruned.deletedEvents,
      },
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 3. High-traffic HTTP /api/event + Redis (appendfsync everysec) + BullMQ + Coalescing Worker -> DuckDB end-to-end. */
async function benchHttpRedisHighTraffic() {
  const port = 18195;
  const cname = `evumi-scale-redis-${Date.now()}`;
  const dir = mkdtempSync(join(tmpdir(), "evumi-scale-http-"));
  const savedEnv: Record<string, string | undefined> = {};
  const overrides: Record<string, string> = {
    INTAKE_DIAGNOSTICS: "false",
    INGEST_MAX_RECEIVING: "8192",
    INGEST_MAX_PENDING: "16384",
    INGEST_BATCH_MAX_EVENTS: String(batchEvents),
    INGEST_BATCH_MAX_BYTES: "1048576",
    INGEST_FLUSH_MS: "25",
    INGEST_QUEUE_CAPACITY: "20000",
    INGEST_TEAM_PARTITIONS: "4",
    INGEST_COALESCE_MAX_EVENTS: String(coalesceEvents),
    INGEST_COALESCE_MAX_BATCHES: "64",
  };
  for (const [k, v] of Object.entries(overrides)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }

  try {
    const startRedis = Bun.spawnSync(
      [
        "docker", "run", "-d", "--rm", "--name", cname, "-p", `127.0.0.1:${port}:6379`,
        "redis:7.4.6-alpine",
        "redis-server", "--appendonly", "yes", "--appendfsync", "everysec", "--no-appendfsync-on-rewrite", "yes",
        "--save", "", "--maxmemory", "1gb", "--maxmemory-policy", "noeviction",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (startRedis.exitCode !== 0) throw new Error(`Redis start failed: ${startRedis.stderr.toString()}`);
    for (let i = 0; i < 30; i++) {
      const p = Bun.spawnSync(["docker", "exec", cname, "redis-cli", "ping"], { stdout: "pipe" });
      if (p.exitCode === 0 && p.stdout.toString().includes("PONG")) break;
      await Bun.sleep(200);
    }

    const db = new ControlDatabase(join(dir, "control.sqlite"));
    db.sqlite.query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES ('u1','Bench','b@t.com',1,NULL,1,1)").run();
    const team = db.createTeam("u1", "Bench");
    const sites = Array.from({ length: 4 }, (_, i) => db.createSite("u1", team.id, `s${i}.bench.evumi.test`, "UTC"));

    const redisUrl = `redis://127.0.0.1:${port}/0`;
    const store = await AnalyticsStore.open(join(dir, "analytics"), {
      memoryLimit: "2GB",
      threads: 4,
      checkpointThreshold: "512MB",
      dedupCacheBytes: 32 * 1024 * 1024,
      sessionCacheMax: 200_000,
    });
    const queue = new IngestQueue(redisUrl);
    const worker = ingestWorker(redisUrl, (b) => store.ingest(b), {
      maxWorkers: 4,
      consumeMany: (batches) => store.ingestMany(batches),
    });
    const classifier = createAgentClassifier();
    const receive = createIngestService({
      config: {
        appUrl: "http://127.0.0.1:18194",
        port: 18194,
        sqlitePath: join(dir, "control.sqlite"),
        redisUrl,
        analyticsUrl: "http://127.0.0.1:18196",
        analyticsPort: 18196,
        dataDir: join(dir, "analytics"),
        importsDir: dir,
        authSecret: "a".repeat(64),
        internalSecret: "b".repeat(64),
        trustProxy: true,
        allowSignup: false,
      },
      source: localIngestSource(db),
      queue,
      bots: undefined as any,
      getPeer: () => "127.0.0.1",
      classifier,
    });

    const ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36";
    const payloads = sites.map((s) =>
      JSON.stringify({ n: "pageview", d: s.domain, u: `https://${s.domain}/pages/1?utm_source=bench`, r: "https://google.com/", p: { plan: "pro" } }),
    );
    const mkReq = (id: number) =>
      new Request("http://127.0.0.1:18194/api/event", {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          "user-agent": ua,
          "x-forwarded-for": `198.51.${(id >> 8) & 255}.${id & 255}`,
        },
        body: payloads[id % payloads.length]!,
      });

    // Warm classifier & routes
    for (let i = 0; i < sites.length; i++) await receive(mkReq(i));

    const intakeLevels: any[] = [];
    for (const concurrency of [128, 512, 1024]) {
      let ok = 0, s503 = 0, otherErr = 0, seq = 0;
      const lats: number[] = [];
      const t0 = performance.now();
      const end = t0 + 4000;
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          while (performance.now() < end) {
            const ts = performance.now();
            try {
              await receive(mkReq(seq++));
              ok++;
              lats.push(performance.now() - ts);
            } catch (e: any) {
              lats.push(performance.now() - ts);
              if (e?.status === 503) s503++;
              else otherErr++;
            }
          }
        }),
      );
      const elapsedSec = (performance.now() - t0) / 1000;
      const total = ok + s503 + otherErr;
      intakeLevels.push({
        concurrency,
        total,
        accepted: ok,
        status503: s503,
        error503RatePct: total ? Math.round((s503 / total) * 10000) / 100 : 0,
        otherErr,
        acceptedQps: Math.round(ok / elapsedSec),
        p50Ms: pct(lats, 0.5),
        p95Ms: pct(lats, 0.95),
        p99Ms: pct(lats, 0.99),
      });
    }

    // Wait for DuckDB consumer to drain everything accepted into Redis and verify exact counts!
    const drain0 = performance.now();
    while ((await queue.pendingCount()) > 0 && performance.now() - drain0 < 30_000) {
      await Bun.sleep(50);
    }
    const drainMs = Math.round(performance.now() - drain0);
    const totalAccepted = sites.length + intakeLevels.reduce((n, l) => n + l.accepted, 0);
    let totalPersisted = 0;
    for (const s of sites) {
      const ov = await store.overview({
        teamId: team.id,
        siteId: s.id,
        start: Date.now() - DAY_MS,
        end: Date.now() + 60_000,
        timezone: "UTC",
        interval: "hour",
        includeImported: false,
      });
      totalPersisted += ov.events ?? 0;
    }

    await worker.close();
    await queue.close();
    classifier.close();
    await store.close();
    db.close();

    return {
      levels: intakeLevels,
      drainMs,
      totalAccepted,
      totalPersisted,
      exactReconciliation: totalAccepted === totalPersisted,
    };
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    Bun.spawnSync(["docker", "rm", "-f", cname], { stdout: "ignore", stderr: "ignore" });
    rmSync(dir, { recursive: true, force: true });
  }
}

const results: Record<string, unknown> = {
  createdAt: new Date().toISOString(),
  bun: Bun.version,
  arch: `${process.platform}/${process.arch}`,
  config: { coalesceEvents, batchEvents },
};
const save = () => {
  if (outFile) writeFileSync(outFile, JSON.stringify(results, null, 2) + "\n");
};

if (stage === "all" || stage === "1m") {
  console.error("==> Running 1M sustained ingest benchmark...");
  results.ingest1M = await benchIngest1M();
  save();
}
if (stage === "all" || stage === "10m") {
  console.error("==> Running 10M DB concurrent ingest + reports + Phase 2 cold Parquet benchmark...");
  results.db10M = await bench10M();
  save();
}
if (stage === "all" || stage === "http") {
  console.error("==> Running High-Traffic Intake -> Redis -> Coalescing Worker -> DuckDB benchmark...");
  results.httpRedis = await benchHttpRedisHighTraffic();
  save();
}

console.log(JSON.stringify(results, null, 2));
