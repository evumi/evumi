import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Receipt, ReportRequest } from "@evumi/shared";
import { AnalyticsStore } from "./index";
import { receiptWindow } from "./ingest-batch";

const dirs: string[] = [];
const stores: AnalyticsStore[] = [];

afterEach(async () => {
  for (const s of stores.splice(0)) await s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function openStore(
  dir?: string,
  options: Parameters<typeof AnalyticsStore.open>[1] = {},
) {
  const target = dir ?? mkdtempSync(join(tmpdir(), "evumi-perf-test-"));
  if (!dir) dirs.push(target);
  const store = await AnalyticsStore.open(target, { maxAttached: 4, ...options });
  stores.push(store);
  return { store, dir: target };
}

async function closeStore(store: AnalyticsStore) {
  await store.close();
  const idx = stores.indexOf(store);
  if (idx >= 0) stores.splice(idx, 1);
}

const DAY = 86_400_000;
const BASE = Date.UTC(2026, 10, 10, 12, 0, 0);
let seqCounter = 0;

function makeReceipt(overrides: Partial<Receipt> = {}): Receipt {
  const n = ++seqCounter;
  return {
    id: crypto.randomUUID(),
    sequence: String(n),
    receivedAt: BASE + n * 100,
    teamId: "perf-team",
    siteId: "site-a",
    visitorId: `v-${n}`,
    previousVisitorId: `pv-${n}`,
    name: "pageview",
    hostname: "perf.evumi.test",
    pathname: `/p/${n % 50}`,
    referrer: "https://www.google.com/",
    source: "Google",
    props: { plan: n % 2 ? "pro" : "free" },
    interactive: true,
    scrollDepth: null,
    engagementTime: 0,
    trackerVersion: 1,
    utmSource: "google",
    utmMedium: "cpc",
    utmCampaign: "scale",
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
    revenue: null,
    ...overrides,
  };
}

const baseQuery = (overrides: Partial<ReportRequest> = {}): ReportRequest => ({
  teamId: "perf-team",
  siteId: "site-a",
  start: BASE - DAY,
  end: BASE + DAY,
  timezone: "UTC",
  includeImported: false,
  ...overrides,
});

test("ingestMany coalesces 4,096+ events in one DuckDB transaction with idempotent replay and clean rollback", async () => {
  const { store } = await openStore();
  // 8 batches × 512 events = 4,096 events across 500 distinct visitors
  const batches = Array.from({ length: 8 }, (_, bi) => ({
    id: `coal-b-${bi}`,
    teamId: "perf-team",
    events: Array.from({ length: 512 }, (_, ei) => {
      const idx = bi * 512 + ei;
      const vid = `vis-${idx % 500}`;
      return makeReceipt({
        visitorId: vid,
        previousVisitorId: `p-${vid}`,
        receivedAt: BASE + idx * 10,
        pathname: idx < 500 ? "/entry" : "/exit",
        revenue: idx % 100 === 0 ? { amount: "12.500", currency: "USD" } : null,
      });
    }),
  }));

  // Inject an invalid NOT NULL violation in the last batch -> whole coalesced tx rolls back & cache stays clean!
  const poisoned = batches.map((b, i) =>
    i === 7
      ? {
          ...b,
          events: b.events.map((e, j) =>
            j === 511 ? { ...e, hostname: null as unknown as string } : e,
          ),
        }
      : b,
  );
  await expect(store.ingestMany(poisoned)).rejects.toThrow();
  expect(await store.overview(baseQuery())).toMatchObject({ events: 0, visits: 0, visitors: 0 });

  // Re-sending the valid coalesced group succeeds cleanly in a single transaction.
  const res = await store.ingestMany(batches);
  expect(res).toEqual({ duplicate: false, written: 4096, batches: 8 });
  const ov = await store.overview(baseQuery());
  expect(ov).toMatchObject({ events: 4096, pageviews: 4096, visitors: 500, visits: 500, bounceRate: 0 });
  expect(ov.revenue).toEqual([{ currency: "USD", total: 512.5, average: 12.5, conversions: 41 }]);

  // Full idempotent replay of the coalesced group writes 0 rows.
  expect(await store.ingestMany(batches)).toEqual({ duplicate: true, written: 0, batches: 0 });

  // Partial overlap replay: [existing batch 7, brand new batch 8] writes ONLY batch 8!
  const batch8 = {
    id: "coal-b-8",
    teamId: "perf-team",
    events: [makeReceipt({ visitorId: "vis-new-501", receivedAt: BASE + 60_000 })],
  };
  expect(await store.ingestMany([batches[7]!, batch8])).toEqual({ duplicate: false, written: 1, batches: 1 });
  expect(await store.overview(baseQuery())).toMatchObject({ events: 4097, visitors: 501, visits: 501 });
});

test("hot dedup, active session, and coverage caches eliminate steady-state DuckDB reads and handle Bloom promotion", async () => {
  const { store } = await openStore(undefined, {
    dedupCacheBytes: 2 * 1024 * 1024,
    sessionCacheMax: 20_000,
  });
  // Seed >4,500 receipts in the same 1-minute slice to trigger Exact Set -> Bloom Filter promotion.
  const seedEvents = Array.from({ length: 4_500 }, (_, i) =>
    makeReceipt({
      id: `bloom-seed-${i}`,
      visitorId: `bv-${i % 1000}`,
      receivedAt: BASE + (i % 50_000),
    }),
  );
  expect(await store.ingestMany([{ id: "seed-bloom", teamId: "perf-team", events: seedEvents }])).toMatchObject({
    written: 4500,
  });

  // Spy on DuckDB SQL calls during steady-state batch: expect ZERO coverage, events dedup, and sessions SELECT scans!
  const conn = (store as any).connection;
  const queries: string[] = [];
  const origRead = conn.runAndReadAll.bind(conn);
  conn.runAndReadAll = (sql: string, ...args: any[]) => {
    queries.push(sql);
    return origRead(sql, ...args);
  };
  try {
    const steady = Array.from({ length: 256 }, (_, i) =>
      makeReceipt({
        id: `steady-unique-${i}`,
        visitorId: `bv-${i % 1000}`,
        receivedAt: BASE + 55_000 + i,
      }),
    );
    const res = await store.ingest({ id: "steady-1", teamId: "perf-team", events: steady });
    expect(res).toEqual({ duplicate: false, written: 256 });
    expect(queries.some((q) => q.includes("source_coverage"))).toBe(false);
    expect(queries.some((q) => q.includes("FROM ") && q.includes(".sessions"))).toBe(false);
    // Bloom filter has <1e-5 FPR at this load, so 256 unique IDs should not trigger events dedup scan.
    expect(queries.some((q) => q.includes("SELECT id, received_at FROM"))).toBe(false);
  } finally {
    conn.runAndReadAll = origRead;
  }

  // Exact redelivery of a Bloom-indexed receipt within receiptWindow MUST still deduplicate!
  const dup = makeReceipt({ id: "bloom-seed-42", visitorId: "bv-42", receivedAt: BASE + 42 + 120_000 });
  expect((await store.ingest({ id: "bloom-dup", teamId: "perf-team", events: [dup] })).written).toBe(0);

  // Same ID strictly outside receiptWindow is treated as a new receipt!
  const outside = makeReceipt({
    id: "bloom-seed-42",
    visitorId: "bv-42",
    receivedAt: BASE + 42 + receiptWindow + 10_000,
  });
  expect((await store.ingest({ id: "bloom-outside", teamId: "perf-team", events: [outside] })).written).toBe(1);
});

test("ActiveSessionCache enforces strict memory cap and falls back cleanly to DuckDB for evicted sessions", async () => {
  const { store, dir } = await openStore(undefined, { sessionCacheMax: 40 });
  // Ingest 120 distinct visitors (> 40 cache cap) so earliest visitors are evicted from RAM.
  for (let i = 0; i < 120; i++) {
    await store.ingest({
      id: `cap-b-${i}`,
      teamId: "perf-team",
      events: [
        makeReceipt({
          visitorId: `cap-v-${i}`,
          previousVisitorId: `cap-p-${i}`,
          receivedAt: BASE + i * 1_000,
          pathname: "/first",
        }),
      ],
    });
  }
  const alias = [...(store as any).attached.keys()][0] as string;
  const teamCache = (store as any).teamCaches.get(alias);
  expect(teamCache.sessions.size).toBeLessThanOrEqual(40);

  // Visitor 0 was evicted from RAM cache; a second pageview within 30 minutes MUST still join Visitor 0's session!
  await store.ingest({
    id: "cap-return-v0",
    teamId: "perf-team",
    events: [
      makeReceipt({
        visitorId: "cap-v-0",
        previousVisitorId: "cap-p-0",
        receivedAt: BASE + 150_000,
        pathname: "/second",
      }),
    ],
  });
  expect(await store.overview(baseQuery())).toMatchObject({ visitors: 120, visits: 120, pageviews: 121 });

  // Restart recovery: close and reopen store, verify returning visitor still joins active session with zero duplicate sessions.
  await closeStore(store);
  const { store: reopened } = await openStore(dir, { sessionCacheMax: 40 });
  await reopened.ingest({
    id: "cap-post-restart",
    teamId: "perf-team",
    events: [
      makeReceipt({
        visitorId: "cap-v-0",
        previousVisitorId: "cap-p-0",
        receivedAt: BASE + 200_000,
        pathname: "/third",
      }),
    ],
  });
  expect(await reopened.overview(baseQuery())).toMatchObject({ visitors: 120, visits: 120, pageviews: 122 });
  const conn = (reopened as any).connection;
  const reopenedAlias = [...(reopened as any).attached.keys()][0] as string;
  const dupSessions = (
    await conn.runAndReadAll(
      `SELECT count(*)::INTEGER total, count(DISTINCT id)::INTEGER distinct_ids FROM ${reopenedAlias}.sessions`,
    )
  ).getRowObjectsJson()[0];
  expect(dupSessions).toEqual({ total: 120, distinct_ids: 120 });
});

test("batched repair & batched payment origins eliminate N+1 queries for multi-session late arrivals", async () => {
  const { store } = await openStore();
  // Create 10 distinct sessions starting at BASE + 120s
  await store.ingest({
    id: "seed-10",
    teamId: "perf-team",
    events: Array.from({ length: 10 }, (_, i) =>
      makeReceipt({
        visitorId: `late-v-${i}`,
        previousVisitorId: `late-p-${i}`,
        receivedAt: BASE + 120_000 + i * 100,
        pathname: "/later",
        source: "Direct",
        country: "GB",
      }),
    ),
  });

  const conn = (store as any).connection;
  const readSqls: string[] = [];
  const origRead = conn.runAndReadAll.bind(conn);
  conn.runAndReadAll = (sql: string, ...args: any[]) => {
    readSqls.push(sql);
    return origRead(sql, ...args);
  };
  try {
    // Deliver 10 earlier events (one per session) + 10 payment webhooks (for 10 sessions) in ONE coalesced batch!
    const earlierEvents = Array.from({ length: 10 }, (_, i) =>
      makeReceipt({
        visitorId: `late-v-${i}`,
        previousVisitorId: `late-p-${i}`,
        receivedAt: BASE + i * 100,
        pathname: `/true-entry-${i}`,
        source: "Newsletter",
        country: "JP",
      }),
    );
    const paymentEvents = Array.from({ length: 10 }, (_, i) =>
      makeReceipt({
        visitorId: `late-v-${i}`,
        previousVisitorId: `late-p-${i}`,
        receivedAt: BASE + 2 * 3_600_000 + i * 100,
        name: "Payment",
        pathname: "",
        source: "(none)",
        country: "",
        interactive: false,
        paymentWebhook: true,
        revenue: { amount: "25.000", currency: "USD" },
        origin: { at: BASE + 60_000, visitorIds: [`late-v-${i}`] },
      }),
    );
    await store.ingestMany([
      { id: "late-repair-batch", teamId: "perf-team", events: earlierEvents },
      { id: "late-pay-batch", teamId: "perf-team", events: paymentEvents },
    ]);
    // Must execute ONLY 1 batched page-repair query & 1 batched first-attribution query (not 10 each!).
    const pageRepairQueries = readSqls.filter((s) => s.includes("first(pathname ORDER BY received_at,sequence,id)"));
    expect(pageRepairQueries).toHaveLength(1);
    const firstAttrQueries = readSqls.filter((s) => s.includes("QUALIFY row_number() OVER(PARTITION BY e.session_id, e.site_id"));
    expect(firstAttrQueries).toHaveLength(1);
    // Payment origins hit hot ActiveSessionCache or at most 1 batched DB query (never 10 queries!).
    const originQueries = readSqls.filter((s) => s.includes("latest_visitor_id IN") && s.includes("OR visitor_id IN"));
    expect(originQueries.length).toBeLessThanOrEqual(1);
  } finally {
    conn.runAndReadAll = origRead;
  }

  const wide = baseQuery({ start: BASE - 60_000, end: BASE + 4 * 3_600_000 });
  expect((await store.breakdown(wide, "source")).rows).toMatchObject([
    { name: "Newsletter", visitors: 10, pageviews: 20, revenue: [{ currency: "USD", total: 250, conversions: 10 }] },
  ]);
  expect((await store.breakdown(wide, "country")).rows).toMatchObject([{ name: "JP", pageviews: 20 }]);
  expect((await store.breakdown(wide, "exit_page")).rows).toMatchObject([{ name: "/later", visitors: 10, pageviews: 20 }]);
});

test("Phase 2 hot/cold daily sorted Zstd Parquet tiering: transparent reports, restart, O(1) retention & RowGroup-pruned site delete", async () => {
  const { store, dir } = await openStore();
  // Create 4 days of data across 2 sites:
  // Day -10: site-a ONLY (tests O(1) single-site retention drop with retentionDays=7)
  // Day -4: site-a + site-b (tests shared-partition tombstoning + async physical compaction)
  // Day -3: site-b ONLY (tests RowGroup min/max pruning skipping unrelated partitions on site-a delete)
  // Today (Day 0): site-a + site-b (stays in hot .duckdb)
  const day = (offsetDays: number, offsetMs = 3_600_000) => BASE + offsetDays * DAY + offsetMs;
  await store.ingestMany([
    {
      id: "d-10",
      teamId: "perf-team",
      events: [
        makeReceipt({ siteId: "site-a", visitorId: "va-d10", receivedAt: day(-10, 1000), pathname: "/d10", source: "Organic", revenue: { amount: "10.000", currency: "USD" } }),
        makeReceipt({ siteId: "site-a", visitorId: "va-d10", receivedAt: day(-10, 5000), pathname: "/d10-2" }),
      ],
    },
    {
      id: "d-4",
      teamId: "perf-team",
      events: [
        makeReceipt({ siteId: "site-a", visitorId: "va-d4", receivedAt: day(-4, 1000), pathname: "/d4-a", source: "Google" }),
        makeReceipt({ siteId: "site-b", visitorId: "vb-d4", receivedAt: day(-4, 2000), pathname: "/d4-b", source: "GitHub" }),
      ],
    },
    {
      id: "d-3",
      teamId: "perf-team",
      events: [
        makeReceipt({ siteId: "site-b", visitorId: "vb-d3", receivedAt: day(-3, 1000), pathname: "/d3-b", source: "Twitter" }),
      ],
    },
    {
      id: "d-0",
      teamId: "perf-team",
      events: [
        makeReceipt({ siteId: "site-a", visitorId: "va-d0", receivedAt: day(0, 1000), pathname: "/today-a", source: "Direct" }),
        makeReceipt({ siteId: "site-b", visitorId: "vb-d0", receivedAt: day(0, 2000), pathname: "/today-b", source: "Direct" }),
      ],
    },
  ]);

  const fullRangeA = baseQuery({ siteId: "site-a", start: BASE - 12 * DAY, end: BASE + DAY });
  const fullRangeB = baseQuery({ siteId: "site-b", start: BASE - 12 * DAY, end: BASE + DAY });
  const beforeA = await store.overview(fullRangeA);
  const beforeB = await store.overview(fullRangeB);
  expect(beforeA).toMatchObject({ visitors: 3, visits: 3, pageviews: 4 });
  expect(beforeB).toMatchObject({ visitors: 3, visits: 3, pageviews: 3 });

  // Archive days strictly older than 2 days (archives Day -10, -4, -3 into Zstd Parquet; Day 0 stays hot!)
  const archived = await store.archiveColdDays("perf-team", { hotRetentionDays: 2, now: BASE + 12 * 3_600_000 });
  expect(archived.archivedDays).toHaveLength(3);
  expect(archived.archivedEvents).toBe(5);
  expect(archived.archivedSessions).toBe(4);
  expect(archived.coldBytesWritten).toBeGreaterThan(0);

  const stats = await store.coldTierStats("perf-team");
  expect(stats).toMatchObject({
    eventPartitions: 3,
    sessionPartitions: 3,
    coldEvents: 5,
    coldSessions: 4,
    hotEvents: 2,
    hotSessions: 2,
    pendingCompactions: 0,
  });

  // Reports across hot + cold boundary match pre-archive results 100%!
  expect(await store.overview(fullRangeA)).toMatchObject({ visitors: 3, visits: 3, pageviews: 4, revenue: [{ currency: "USD", total: 10, average: 10, conversions: 1 }] });
  expect(await store.overview(fullRangeB)).toMatchObject({ visitors: 3, visits: 3, pageviews: 3 });
  expect((await store.exportRawEvents("perf-team", "site-a", { start: BASE - 12 * DAY, end: BASE + DAY }, "ndjson")).rows).toBe(4);

  // Hot-only fast path: "Today" query skips `${db}.tiered` completely!
  const alias = [...(store as any).attached.keys()][0] as string;
  expect((store as any).readScope(alias, BASE - 3_600_000)).toBe(alias);
  expect((store as any).readScope(alias, BASE - 10 * DAY)).toBe(`${alias}.tiered`);

  // Renewal payment webhook arriving today referencing archived Day -10 checkout visit still inherits "Organic"!
  await store.ingest({
    id: "cold-renewal",
    teamId: "perf-team",
    events: [
      makeReceipt({
        siteId: "site-a",
        visitorId: "va-d10",
        receivedAt: day(0, 10_000),
        name: "Renewal",
        pathname: "",
        source: "(none)",
        interactive: false,
        paymentWebhook: true,
        revenue: { amount: "30.000", currency: "USD" },
        origin: { at: day(-10, 2000), visitorIds: ["va-d10"] },
      }),
    ],
  });
  const sourcesA = await store.breakdown(fullRangeA, "source", 20);
  expect(sourcesA.rows.find((r) => r.name === "Organic")?.revenue?.[0]?.total).toBe(40);

  // Restart store: verify cold Parquet views auto-rebuild on reopen.
  await closeStore(store);
  const { store: reopened } = await openStore(dir);
  expect(await reopened.overview(fullRangeA)).toMatchObject({ visitors: 3, visits: 3, pageviews: 4 });

  // O(1) retention pruning: Day -10's 2 pageviews and unreferenced session drop in O(1),
  // while Day 0's sessionless Renewal ($30, inherited "Organic") stays visible!
  const coldDir = join(dir, "cold", alias, "events");
  const dayDirsBefore = readdirSync(coldDir);
  expect(dayDirsBefore).toHaveLength(3);
  const pruned = await reopened.pruneSiteRetention("perf-team", "site-a", 7, BASE + 10 * 3_600_000);
  expect(pruned.deletedEvents).toBe(2);
  expect(pruned.deletedSessions).toBe(1);
  // Day -10 events partition dropped from catalog (now 2 event partitions left: Day -4 & Day -3).
  expect((await reopened.coldTierStats("perf-team")).eventPartitions).toBe(2);
  // Day 0 Renewal ($30) stays visible in overview & Organic breakdown!
  expect(await reopened.overview(fullRangeA)).toMatchObject({
    visitors: 2,
    visits: 2,
    pageviews: 2,
    revenue: [{ currency: "USD", total: 30, average: 30, conversions: 1 }],
  });
  // Sibling site-b is 100% untouched!
  expect(await reopened.overview(fullRangeB)).toMatchObject({ visitors: 3, visits: 3, pageviews: 3 });

  // Delete site-a: skips Day -3 (site-b only), tombstones shared Day -4 immediately, deletes hot site-a!
  const deleted = await reopened.deleteSiteData("perf-team", "site-a");
  expect(deleted.events).toBeGreaterThanOrEqual(2);
  expect(await reopened.overview(fullRangeA)).toMatchObject({ visitors: 0, visits: 0, pageviews: 0, events: 0 });
  expect(await reopened.overview(fullRangeB)).toMatchObject({ visitors: 3, visits: 3, pageviews: 3 });

  // Explicitly drain physical compaction -> shared Day -4 Parquet rewritten without site-a, pendingCompactions = 0!
  await reopened.compactColdPartitions("perf-team");
  const afterCompact = await reopened.coldTierStats("perf-team");
  expect(afterCompact.pendingCompactions).toBe(0);
  expect(afterCompact.coldEvents).toBe(2); // vb-d4 + vb-d3
  expect(await reopened.overview(fullRangeB)).toMatchObject({ visitors: 3, visits: 3, pageviews: 3 });
  expect(existsSync(coldDir)).toBe(true);
});

test("review regressions: multi-batch migration capture coherence, midnight/cold payment origins, batched repair bounds, cold schema evolution, import overlap, tombstoned retention & repair guards", async () => {
  // 1. C3: Multi-batch ingestMany during active native migration (capturing=true) must NOT create
  //    duplicate session rows or duplicate events across sub-batches in the same transaction.
  const { store: migStore } = await openStore(undefined, { migration: { mode: "source" } });
  await migStore.ingest({
    id: "mig-seed",
    teamId: "perf-team",
    events: [makeReceipt({ id: "mig-e0", visitorId: "mig-v1", receivedAt: BASE, pathname: "/0" })],
  });
  await migStore.migration({
    action: "start",
    teamId: "perf-team",
    migrationId: "mig-1",
    cutoff: BASE + 1000,
  });
  const sharedDupId = "mig-dup-rcpt";
  await migStore.ingestMany([
    {
      id: "mig-b1",
      teamId: "perf-team",
      events: [
        makeReceipt({ id: sharedDupId, visitorId: "mig-v1", receivedAt: BASE + 2000, pathname: "/1" }),
        makeReceipt({ id: "mig-new-1", visitorId: "mig-v2", receivedAt: BASE + 2100, pathname: "/v2-a" }),
      ],
    },
    {
      id: "mig-b2",
      teamId: "perf-team",
      events: [
        makeReceipt({ id: sharedDupId, visitorId: "mig-v1", receivedAt: BASE + 2500, pathname: "/dup" }),
        makeReceipt({ id: "mig-e2", visitorId: "mig-v1", receivedAt: BASE + 3000, pathname: "/2" }),
        makeReceipt({ id: "mig-new-2", visitorId: "mig-v2", receivedAt: BASE + 3100, pathname: "/v2-b" }),
      ],
    },
  ]);
  const migConn = (migStore as any).connection;
  const migAlias = [...(migStore as any).attached.keys()][0] as string;
  const migSessionRows = (
    await migConn.runAndReadAll(`SELECT visitor_id, pageviews FROM ${migAlias}.sessions ORDER BY visitor_id`)
  ).getRowObjectsJson() as Array<{ visitor_id: string; pageviews: string | number }>;
  // Exactly 1 session row for mig-v1 (3 pageviews, no duplicate session row) and 1 for mig-v2 (2 pageviews)!
  expect(migSessionRows.map((r) => ({ visitor_id: r.visitor_id, pageviews: Number(r.pageviews) }))).toEqual([
    { visitor_id: "mig-v1", pageviews: 3 },
    { visitor_id: "mig-v2", pageviews: 2 },
  ]);
  expect(await migStore.overview(baseQuery({ start: BASE - 1000, end: BASE + 60_000 }))).toMatchObject({
    visitors: 2,
    visits: 2,
    pageviews: 5,
  });

  // 2. C5a (midnight visitor_id rotation) + M1 (batched multi-session repair with earlier attached payment webhook)
  const { store, dir } = await openStore();
  // Session A: starts with V1, rotates to V2 across UTC midnight -> payment webhook references V1
  await store.ingestMany([
    {
      id: "rot-1",
      teamId: "perf-team",
      events: [
        makeReceipt({ visitorId: "v-pre-midnight", receivedAt: BASE + 10_000, source: "Podcast", pathname: "/checkout" }),
      ],
    },
    {
      id: "rot-2",
      teamId: "perf-team",
      events: [
        makeReceipt({
          visitorId: "v-post-midnight",
          previousVisitorId: "v-pre-midnight",
          receivedAt: BASE + 20_000,
          source: "Direct",
          pathname: "/thanks",
        }),
      ],
    },
  ]);
  await store.ingest({
    id: "rot-pay",
    teamId: "perf-team",
    events: [
      makeReceipt({
        visitorId: "v-pre-midnight",
        receivedAt: BASE + 30_000,
        name: "CheckoutPaid",
        pathname: "",
        source: "(none)",
        interactive: false,
        paymentWebhook: true,
        revenue: { amount: "50.000", currency: "USD" },
        origin: { at: BASE + 12_000, visitorIds: ["v-pre-midnight"] },
      }),
    ],
  });
  const rotSources = await store.breakdown(baseQuery({ start: BASE, end: BASE + 60_000 }), "source", 10);
  expect(rotSources.rows.find((r) => r.name === "Podcast")?.revenue?.[0]?.total).toBe(50);

  // M1: Two sessions repaired in a single batch where S1 has an earlier attached payment webhook (< S1.started_at)
  const m1Base = BASE + 2 * 3_600_000;
  await store.ingest({
    id: "m1-initial",
    teamId: "perf-team",
    events: [
      makeReceipt({ visitorId: "m1-s1", receivedAt: m1Base + 100_000, source: "InitialOld", pathname: "/s1-late" }),
      makeReceipt({ visitorId: "m1-s2", receivedAt: m1Base + 100_000, source: "S2Old", pathname: "/s2-late" }),
    ],
  });
  // Attach payment webhook to S1 with timestamp 20s BEFORE S1's later repair entry!
  await store.ingest({
    id: "m1-early-pay",
    teamId: "perf-team",
    events: [
      makeReceipt({
        visitorId: "m1-s1",
        receivedAt: m1Base + 40_000,
        name: "Payment",
        pathname: "",
        source: "WrongPaySource",
        interactive: false,
        paymentWebhook: true,
        revenue: { amount: "10.000", currency: "USD" },
        origin: { at: m1Base + 100_000, visitorIds: ["m1-s1"] },
      }),
    ],
  });
  // Repair both S1 (new start m1Base+80s) and S2 (new start m1Base+10s -> globalMinStart < m1Base+40s!)
  await store.ingest({
    id: "m1-repair",
    teamId: "perf-team",
    events: [
      makeReceipt({ visitorId: "m1-s1", receivedAt: m1Base + 80_000, source: "TrueS1Entry", pathname: "/s1-entry" }),
      makeReceipt({ visitorId: "m1-s2", receivedAt: m1Base + 10_000, source: "TrueS2Entry", pathname: "/s2-entry" }),
    ],
  });
  const m1Sources = await store.breakdown(baseQuery({ start: m1Base, end: m1Base + 200_000 }), "source", 10);
  expect(m1Sources.rows.map((r) => r.name).sort()).toEqual(["TrueS1Entry", "TrueS2Entry"]);

  // 3. H7 (0-day archive does NOT create cold_partitions), C5b (empty hot + cold renewal),
  //    H8 (import coverage sees cold), H9a (schema evolution), H9d (tombstone retention count), M3a/M3b!
  const { store: coldStore, dir: coldDir } = await openStore();
  const d10 = BASE - 10 * DAY + 3_600_000;
  await coldStore.ingest({
    id: "c-only-old",
    teamId: "perf-team",
    events: [
      makeReceipt({ siteId: "site-a", visitorId: "cold-v1", receivedAt: d10, source: "ColdRef", pathname: "/old-a" }),
      makeReceipt({ siteId: "site-b", visitorId: "cold-v2", receivedAt: d10 + 1000, source: "Other", pathname: "/old-b" }),
    ],
  });
  // 0-day archive run (hotRetentionDays=30) must NOT create cold_partitions table!
  const emptyArch = await coldStore.archiveColdDays("perf-team", { hotRetentionDays: 30, now: BASE });
  expect(emptyArch.archivedDays).toEqual([]);
  const coldConn = (coldStore as any).connection;
  const coldAlias = [...(coldStore as any).attached.keys()][0] as string;
  const tblCheck = (
    await coldConn.runAndReadAll(
      `SELECT 1 FROM duckdb_tables() WHERE database_name=? AND schema_name='main' AND table_name='cold_partitions'`,
      [coldAlias],
    )
  ).getRowObjectsJson();
  expect(tblCheck).toHaveLength(0);

  // Invalid inputs reject with HTTP 400 (M3a)
  await expect(coldStore.archiveColdDays("perf-team", { hotRetentionDays: 0 })).rejects.toMatchObject({ status: 400 });
  await expect(coldStore.compactColdPartitions("perf-team", 0)).rejects.toMatchObject({ status: 400 });

  // Archive Day -10 -> hot events & sessions are now 100% EMPTY!
  const arch = await coldStore.archiveColdDays("perf-team", { hotRetentionDays: 2, now: BASE });
  expect(arch.archivedEvents).toBe(2);
  expect(arch.archivedSessions).toBe(2);

  // C5b: With hot sessions COMPLETELY empty after archival, renewal webhook referencing cold Day -10
  // MUST NOT be falsely answered definitive=true from empty ActiveSessionCache; must inherit "ColdRef"!
  await coldStore.ingest({
    id: "empty-hot-cold-renewal",
    teamId: "perf-team",
    events: [
      makeReceipt({
        siteId: "site-a",
        visitorId: "cold-v1",
        receivedAt: BASE + 1000,
        name: "Renewal",
        pathname: "",
        source: "(none)",
        interactive: false,
        paymentWebhook: true,
        revenue: { amount: "75.000", currency: "USD" },
        origin: { at: d10 + 500, visitorIds: ["cold-v1"] },
      }),
    ],
  });
  const coldRenewalBreak = await coldStore.breakdown(
    baseQuery({ siteId: "site-a", start: BASE - 12 * DAY, end: BASE + DAY }),
    "source",
    10,
  );
  expect(coldRenewalBreak.rows.find((r) => r.name === "ColdRef")?.revenue?.[0]?.total).toBe(75);

  // H8: ImportStorage.checkCoverage must detect cold-archived native events on Day -10!
  const day10Utc = new Date(d10).toISOString().slice(0, 10);
  const cov = await coldStore.checkImportCoverage("perf-team", "site-a", {
    timezone: "UTC",
    startDate: day10Utc,
    endDate: day10Utc,
    datasets: ["imported_visitors"],
  });
  expect(cov.canImport).toBe(false);
  expect(cov.conflicts.some((c) => c.reason === "native_event_coverage")).toBe(true);

  // M3b: repairDimensions / repairClock across cold-archived day must return 409!
  await expect(
    coldStore.repairDimensions(baseQuery({ siteId: "site-a", start: d10 - 1000, end: d10 + 10_000 }), {
      kind: "source",
      from: "ColdRef",
      to: "Edited",
    }),
  ).rejects.toMatchObject({ status: 409 });

  // H9a: Future schema evolution (ALTER TABLE ADD COLUMN) must NOT break cold tiered views on reopen!
  await coldConn.run(`ALTER TABLE ${coldAlias}.events ADD COLUMN IF NOT EXISTS future_tag VARCHAR DEFAULT 'v2'`);
  await closeStore(coldStore);
  const { store: evoStore } = await openStore(coldDir);
  expect(
    await evoStore.overview(baseQuery({ siteId: "site-a", start: BASE - 12 * DAY, end: BASE + DAY })),
  ).toMatchObject({ visitors: 1, visits: 1, pageviews: 1, revenue: [{ currency: "USD", total: 75, conversions: 1 }] });

  // H9d: Tombstone site-b first, then prune site-a with retention that preserves Day -10 -> deletedEvents MUST be 0 (no double count of site-b)!
  await evoStore.deleteSiteData("perf-team", "site-b");
  const keepPrune = await evoStore.pruneSiteRetention("perf-team", "site-a", 30, BASE);
  expect(keepPrune.deletedEvents).toBe(0);
  expect(keepPrune.deletedSessions).toBe(0);

  // H9d straddling-session guard: cold session on Day -10 with attached payment webhook 5 min later
  // across retention cutoff MUST preserve the session so the surviving attached payment stays visible!
  const { store: straddleStore } = await openStore();
  const sDay = BASE - 10 * DAY + 12 * 3_600_000;
  await straddleStore.ingest({
    id: "straddle-1",
    teamId: "perf-team",
    events: [
      makeReceipt({ siteId: "site-s", visitorId: "vs-1", receivedAt: sDay - 5 * 60_000, source: "Campaign", pathname: "/buy" }),
      makeReceipt({
        siteId: "site-s",
        visitorId: "vs-1",
        receivedAt: sDay + 5 * 60_000,
        name: "CheckoutPaid",
        pathname: "",
        source: "(none)",
        interactive: false,
        paymentWebhook: true,
        revenue: { amount: "99.000", currency: "USD" },
        origin: { at: sDay - 5 * 60_000, visitorIds: ["vs-1"] },
      }),
    ],
  });
  await straddleStore.archiveColdDays("perf-team", { hotRetentionDays: 2, now: BASE });
  // Prune with cutoff right at `sDay` (between pageview at sDay-5m and attached payment at sDay+5m):
  const straddlePrune = await straddleStore.pruneSiteRetention("perf-team", "site-s", 10, sDay + 10 * DAY);
  // Both pageview (protected by surviving attached payment within SESSION_WINDOW_MS) and session are preserved!
  expect(straddlePrune.deletedEvents).toBe(0);
  expect(straddlePrune.deletedSessions).toBe(0);
  expect(
    await straddleStore.overview(baseQuery({ siteId: "site-s", start: sDay - 3_600_000, end: sDay + 3_600_000 })),
  ).toMatchObject({ revenue: [{ currency: "USD", total: 99, conversions: 1 }] });
});
