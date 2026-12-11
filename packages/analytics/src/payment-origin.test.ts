import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ERROR_EVENT_NAME, UNATTRIBUTED_PAYMENT_SOURCE, WEB_VITALS_EVENT_NAME, type GoalDefinition, type Receipt, type ReportRequest } from "@evumi/shared";
import { AnalyticsStore } from "./index";
import { funnelResult, type JourneyEvent } from "./funnels";

const dirs: string[] = [];
const stores: AnalyticsStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
async function openStore() {
  const dir = mkdtempSync(join(tmpdir(), "evumi-payment-origin-"));
  dirs.push(dir);
  const store = await AnalyticsStore.open(dir);
  stores.push(store);
  return store;
}

const scope = { teamId: "pay-team", siteId: "pay-site", timezone: "UTC" };
const at = Date.UTC(2026, 9, 1, 10, 0, 0);
const minute = 60_000;
let sequence = 0;
function event(visitor: string, name: string, offset: number, extra: Partial<Receipt> = {}): Receipt {
  return {
    id: crypto.randomUUID(), sequence: String(++sequence), receivedAt: at + offset, siteId: scope.siteId, teamId: scope.teamId,
    visitorId: visitor, previousVisitorId: "prev-" + visitor, name, hostname: "shop.test", pathname: "/pricing",
    referrer: "https://www.google.com/search", source: "Google", props: {}, interactive: true, scrollDepth: null, engagementTime: 0,
    trackerVersion: 1, utmSource: "google", utmMedium: "cpc", utmCampaign: "fall", utmContent: "", utmTerm: "",
    browser: "Chrome", os: "macOS", device: "Desktop", country: "US", revenue: null, ...extra,
  };
}
/** A receipt as the payment webhook builds it: no acquisition of its own. */
function payment(visitor: string, offset: number, amount: string, origin?: Receipt["origin"], extra: Partial<Receipt> = {}): Receipt {
  return event(visitor, "Payment", offset, {
    pathname: "", referrer: "", source: UNATTRIBUTED_PAYMENT_SOURCE, utmSource: "", utmMedium: "", utmCampaign: "",
    browser: "", os: "", device: "", country: "", interactive: false, paymentWebhook: true,
    props: { provider: "stripe" }, revenue: { amount, currency: "USD" },
    ...(origin ? { origin } : {}), ...extra,
  });
}
const range = (days = 400): ReportRequest => ({ ...scope, start: at - 86_400_000, end: at + days * 86_400_000 });
const batch = (events: Receipt[]) => ({ id: crypto.randomUUID(), teamId: scope.teamId, events });
async function sources(store: AnalyticsStore, q = range()) {
  const report = await store.breakdown(q, "source", 20);
  return Object.fromEntries(report.rows.map((row) => [row.name, { visitors: row.visitors, revenue: row.revenue?.[0]?.total ?? null }]));
}

test("a payment during the visit joins it without adding a visit or a visitor", async () => {
  const store = await openStore();
  await store.ingest(batch([event("v1", "pageview", 0)]));
  await store.ingest(batch([payment("v1", 5 * minute, "49.00", { at: at + minute, visitorIds: ["v1", "prev-v1"] })]));
  const overview = await store.overviewTotals(range());
  expect(overview.visitors).toBe(1);
  expect(overview.visits).toBe(1);
  expect(overview.revenue).toEqual([{ currency: "USD", total: 49, average: 49, conversions: 1 }]);
  expect(await sources(store)).toEqual({ Google: { visitors: 1, revenue: 49 } });
});

test("a payment after the visit ended inherits that visit's source", async () => {
  const store = await openStore();
  await store.ingest(batch([event("v1", "pageview", 0), event("v2", "pageview", minute, { source: "Bing", utmSource: "bing" })]));
  // Three hours later: the visit that started checkout is over, a renewal months later even more so.
  await store.ingest(batch([payment("v1", 180 * minute, "20.00", { at: at + 2 * minute, visitorIds: ["v1", "prev-v1"] })]));
  await store.ingest(batch([payment("v1", 90 * 1440 * minute, "20.00", { at: at + 2 * minute, visitorIds: ["v1", "prev-v1"] }, { name: "Renewal" })]));
  const bySource = await sources(store);
  expect(bySource.Google).toEqual({ visitors: 1, revenue: 40 });
  expect(bySource.Bing).toEqual({ visitors: 1, revenue: null });
  expect(bySource[UNATTRIBUTED_PAYMENT_SOURCE]).toBeUndefined();
  const campaigns = await store.breakdown(range(), "utm_campaign", 20);
  expect(campaigns.rows.find((row) => row.name === "fall")?.revenue?.[0]?.total).toBe(40);
  // Late payments and renewals inherit the original visit's source without creating synthetic visits.
  const overview = await store.overviewTotals(range());
  expect(overview.visitors).toBe(2);
  expect(overview.visits).toBe(2);
  expect(overview.bounceRate).toBe(100);
  expect(overview.visitDuration).toBe(0);
});

test("a payment in the same batch as its visit still finds it", async () => {
  const store = await openStore();
  await store.ingest(batch([
    event("v1", "pageview", 0),
    payment("v1", 120 * minute, "9.00", { at: at + minute, visitorIds: ["v1"] }),
  ]));
  expect(await sources(store)).toEqual({ Google: { visitors: 1, revenue: 9 } });
});

test("without a token, or when the visit is unknown, revenue is counted as unattributed", async () => {
  const store = await openStore();
  await store.ingest(batch([event("v1", "pageview", 0)]));
  await store.ingest(batch([
    payment("anon-payment-1", 10 * minute, "30.00"),
    // A token for a visitor this site never saw (or whose data was deleted).
    payment("ghost", 11 * minute, "5.00", { at: at + minute, visitorIds: ["ghost", "prev-ghost"] }),
  ]));
  const bySource = await sources(store);
  expect(bySource.Google).toEqual({ visitors: 1, revenue: null });
  expect(bySource[UNATTRIBUTED_PAYMENT_SOURCE]).toEqual({ visitors: 0, revenue: 35 });
  const overview = await store.overviewTotals(range());
  expect(overview.revenue).toEqual([{ currency: "USD", total: 35, average: 17.5, conversions: 2 }]);
  // Unattributed payments count as revenue without inflating traffic metrics.
  expect([overview.visitors, overview.visits, overview.bounceRate, overview.visitDuration]).toEqual([1, 1, 100, 0]);
  const channels = await store.breakdown(range(), "channel", 20);
  expect(channels.rows.find((row) => row.name === "Referral")?.revenue?.[0]?.total).toBe(35);
});

test("a payment never replaces the source of a visit it joins", async () => {
  const store = await openStore();
  // The visitor came back (a new visit) before the delayed webhook for an earlier payment arrived,
  // and the visit that started checkout is not on record.
  await store.ingest(batch([event("v1", "pageview", 60 * minute, { source: "Newsletter", utmSource: "", utmMedium: "", utmCampaign: "" })]));
  await store.ingest(batch([payment("v1", 59 * minute, "15.00", { at: at - 600 * minute, visitorIds: ["v1"] })]));
  expect(await sources(store)).toEqual({ Newsletter: { visitors: 1, revenue: 15 } });
  const overview = await store.overviewTotals(range());
  expect(overview.visits).toBe(1);
});

test("a redelivered payment is stored once and a refund is negative revenue under its own event", async () => {
  const store = await openStore();
  await store.ingest(batch([event("v1", "pageview", 0)]));
  const paid = payment("v1", 2 * minute, "100.00", { at, visitorIds: ["v1"] }, { id: "payment-receipt" });
  expect((await store.ingest(batch([paid]))).written).toBe(1);
  // A redelivery days later rebuilds the same receipt: same id, same provider time.
  expect((await store.ingest(batch([{ ...paid, sequence: "999" }]))).written).toBe(0);
  await store.ingest(batch([payment("v1", 3 * 1440 * minute, "-40.00", { at, visitorIds: ["v1"] }, { name: "Refund" })]));
  const overview = await store.overviewTotals(range());
  expect(overview.revenue).toEqual([{ currency: "USD", total: 60, average: 30, conversions: 2 }]);
  expect((await sources(store)).Google).toEqual({ visitors: 1, revenue: 60 });
  const goals = await store.goals(range(), [
    { id: "g-pay", name: "Payment", kind: "event", value: "Payment" },
    { id: "g-refund", name: "Refund", kind: "event", value: "Refund" },
  ]);
  expect(goals.find((goal) => goal.id === "g-pay")?.revenue).toEqual([{ currency: "USD", total: 100, average: 100, conversions: 1 }]);
  expect(goals.find((goal) => goal.id === "g-refund")?.revenue).toEqual([{ currency: "USD", total: -40, average: -40, conversions: 1 }]);
  // Refund 3 days later does not inflate visitors or visits.
  expect([overview.visitors, overview.visits]).toEqual([1, 1]);
});

test("an overlapping later Visit 2 neither overwrites origin attribution nor loses its own acquisition", async () => {
  const store = await openStore();
  // Visit 1 from Google (fall campaign) starts checkout at t=0.
  await store.ingest(batch([event("v1", "pageview", 0, { source: "Google", utmSource: "google", utmMedium: "cpc", utmCampaign: "fall", country: "US", device: "Desktop" })]));
  // Visit 2 from Newsletter (winter campaign) starts 60 minutes later.
  await store.ingest(batch([event("v1", "pageview", 60 * minute, { source: "Newsletter", utmSource: "newsletter", utmMedium: "email", utmCampaign: "winter", country: "DE", device: "Mobile" })]));
  // Payment from Visit 1 arrives overlapping Visit 2 (both slightly before and slightly after Visit 2's start).
  await store.ingest(batch([
    payment("v1", 59 * minute, "25.00", { at: at + minute, visitorIds: ["v1"] }),
    payment("v1", 61 * minute, "35.00", { at: at + minute, visitorIds: ["v1"] }),
  ]));
  const bySource = await sources(store);
  // Both payments keep Visit 1's Google attribution; Visit 2 remains Newsletter with 0 revenue.
  expect(bySource).toEqual({
    Google: { visitors: 1, revenue: 60 },
    Newsletter: { visitors: 1, revenue: null },
  });
  const campaigns = await store.breakdown(range(), "utm_campaign", 20);
  expect(campaigns.rows.find((r) => r.name === "fall")?.revenue?.[0]?.total).toBe(60);
  expect(campaigns.rows.find((r) => r.name === "winter")?.visitors).toBe(1);
  expect(campaigns.rows.find((r) => r.name === "winter")?.revenue).toBeUndefined();
  const overview = await store.overviewTotals(range());
  expect([overview.visitors, overview.visits]).toEqual([1, 2]);
});

test("legacy origin sessions with NULL sessions.attribution backfill attribution from events", async () => {
  const store = await openStore();
  await store.ingest(batch([event("v1", "pageview", 0, { source: "Google", utmSource: "google", utmCampaign: "legacy-fall", country: "GB" })]));
  // Simulate a pre-v6 session row whose attribution column is NULL.
  const conn = (store as unknown as { connection: { run(sql: string): Promise<unknown> }; attached: Map<string, string> });
  const alias = [...conn.attached.keys()][0]!;
  await conn.connection.run(`UPDATE ${alias}.sessions SET attribution=NULL`);
  await store.ingest(batch([payment("v1", 120 * minute, "50.00", { at: at + minute, visitorIds: ["v1"] })]));
  const campaigns = await store.breakdown(range(), "utm_campaign", 20);
  expect(campaigns.rows.find((r) => r.name === "legacy-fall")?.revenue?.[0]?.total).toBe(50);
  const stats = await store.statsQuery(scope, {
    site_id: "shop.test",
    metrics: ["visitors", "visits", "total_revenue"],
    dimensions: ["visit:source"],
    date_range: [new Date(range().start).toISOString(), new Date(range().end - 1).toISOString()],
  });
  expect(stats.results).toEqual([{ dimensions: ["Google"], metrics: [1, 1, { value: 50, currency: "USD" }] }]);
});

test("cross-boundary attached payments and diagnostic events stay visible in Dashboard, Stats API, Errors, Web Vitals, Retention, and Funnels/Explore", async () => {
  const store = await openStore();
  const day1 = Date.UTC(2026, 9, 1, 0, 0, 0);
  const day2 = Date.UTC(2026, 9, 2, 0, 0, 0);
  const day3 = Date.UTC(2026, 9, 3, 0, 0, 0);
  const atOffset = (ts: number) => ts - at;

  // Visit starts at 23:55 Day 1; payment + error + web vital attach at 00:05-00:07 Day 2 (within 30m)
  // without extending sessions.last_at past Day 1.
  await store.ingest(batch([
    event("v-cross", "pageview", atOffset(day2 - 5 * minute), { pathname: "/pricing", source: "Google" }),
  ]));
  await store.ingest(batch([
    payment("v-cross", atOffset(day2 + 5 * minute), "79.00", { at: day2 - 4 * minute, visitorIds: ["v-cross"] }),
    event("v-cross", ERROR_EVENT_NAME, atOffset(day2 + 6 * minute), {
      pathname: "/pricing", interactive: false,
      props: { fingerprint: "0123456789abcdef", origin: "own", source: "window", type: "Error", message: "boom", stack: "a /app.js:1:1" },
    }),
    event("v-cross", WEB_VITALS_EVENT_NAME, atOffset(day2 + 7 * minute), {
      pathname: "/pricing", interactive: false,
      props: { metric: "LCP", value: "1200", rating: "good", path: "/pricing" },
    }),
  ]));
  // Reverse boundary: payment arrives at 23:55 Day 2, 10 minutes before a delayed visit starting at 00:05 Day 3.
  await store.ingest(batch([
    event("v-rev", "pageview", atOffset(day3 + 5 * minute), { pathname: "/early-checkout", source: "Newsletter" }),
  ]));
  await store.ingest(batch([
    payment("v-rev", atOffset(day3 - 5 * minute), "29.00", { at: day3 + 5 * minute, visitorIds: ["v-rev"] }),
  ]));

  const day2Query: ReportRequest = { ...scope, start: day2, end: day3 };
  const day2FilteredEntry: ReportRequest = { ...day2Query, filters: [{ dimension: "entry_page", operator: "is", values: ["/pricing"] }] };

  // Dashboard totals, source, entry_page, and entry_page-filtered totals on Day 2 see both payments.
  expect((await store.overviewTotals(day2Query)).revenue).toEqual([{ currency: "USD", total: 108, average: 54, conversions: 2 }]);
  expect((await store.overviewTotals(day2FilteredEntry)).revenue).toEqual([{ currency: "USD", total: 79, average: 79, conversions: 1 }]);
  expect((await store.breakdown(day2Query, "entry_page", 20)).rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "/pricing", revenue: [{ currency: "USD", total: 79, average: 79, conversions: 1 }] }),
      expect.objectContaining({ name: "/early-checkout", revenue: [{ currency: "USD", total: 29, average: 29, conversions: 1 }] }),
    ]),
  );

  // Stats API with session metrics (bounce_rate, visit_duration) and visit:entry_page finds cross-boundary payments.
  const stats = await store.statsQuery(scope, {
    site_id: "shop.test",
    metrics: ["visitors", "visits", "bounce_rate", "visit_duration", "total_revenue"],
    dimensions: ["visit:entry_page"],
    date_range: ["2026-10-02", "2026-10-02"],
  });
  expect(stats.results).toEqual(
    expect.arrayContaining([
      { dimensions: ["/pricing"], metrics: [1, 1, 100, 0, { value: 79, currency: "USD" }] },
      { dimensions: ["/early-checkout"], metrics: [1, 1, 100, 0, { value: 29, currency: "USD" }] },
    ]),
  );

  // Errors & Web Vitals filtered by entry_page across the midnight boundary still find Day 2 diagnostic events.
  const errs = await store.errors(day2FilteredEntry, {});
  expect(errs.summary.occurrences).toBe(1);
  const vitals = await store.webVitals(day2FilteredEntry);
  expect(vitals.metrics.find((m) => m.metric === "LCP")?.samples).toBe(1);

  // Cohort retention filtered by entry_page across the midnight boundary finds the Day 2 Payment cohort.
  const retention = await store.retention({
    ...day2FilteredEntry,
    interval: "day",
    maxBuckets: 1,
    cohortEvent: { kind: "event", name: "Payment" },
    returnEvent: { kind: "event", name: "Payment" },
  });
  expect(retention.totalUsers).toBe(1);

  // Same-session Funnel & Explore include an attached Payment arriving after sessions.last_at.
  const bothDays: ReportRequest = { ...scope, start: day1, end: day3 };
  const sameSessionFunnel = await store.funnel(bothDays, {
    mode: "sequential",
    counting: "sessions",
    windowMinutes: 0,
    steps: [
      { name: "Pricing", kind: "page", value: "/pricing", match: "exact" },
      { name: "Payment", kind: "event", value: "Payment", match: "exact" },
    ],
  });
  expect(sameSessionFunnel.steps.map((s) => s.count)).toEqual([1, 1]);
  expect(sameSessionFunnel.steps[1]?.revenue).toEqual([{ currency: "USD", total: 79, average: 79, conversions: 1 }]);

  const forwardExplore = await store.explore(bothDays, {
    direction: "forward",
    path: [{ kind: "page", value: "/pricing" }],
  });
  expect(forwardExplore.rows).toEqual([{ kind: "event", value: "Payment", count: 1 }]);

  const backwardExplore = await store.explore(day2Query, {
    direction: "backward",
    path: [{ kind: "event", value: "Payment" }],
  });
  expect(backwardExplore.rows).toEqual([{ kind: "page", value: "/pricing", count: 1 }]);
});

test("session merges and delayed attribution updates move and re-attribute attached payments and diagnostic events", async () => {
  const store = await openStore();
  // Session A at t=0 (Google / fall), Session B at t=40m (Bing / winter).
  await store.ingest(batch([
    event("v-merge", "pageview", 0, { pathname: "/entry", source: "Google", utmSource: "google", utmCampaign: "first" }),
  ]));
  await store.ingest(batch([
    event("v-merge", "pageview", 40 * minute, { pathname: "/checkout", source: "Bing", utmSource: "bing", utmCampaign: "second" }),
  ]));
  // Attached payment (t=45m) and JS error (t=46m) sit after Session B's last_at (40m).
  await store.ingest(batch([
    payment("v-merge", 45 * minute, "55.00", { at: at + 41 * minute, visitorIds: ["v-merge"] }),
    event("v-merge", ERROR_EVENT_NAME, 46 * minute, {
      pathname: "/checkout", interactive: false,
      props: { fingerprint: "abcdef0123456789", origin: "own", source: "window", type: "Error", message: "merge-err", stack: "x /a.js:1:1" },
    }),
  ]));
  // Delayed bridging pageview at t=20m merges Session B into Session A (deleting Session B).
  await store.ingest(batch([
    event("v-merge", "pageview", 20 * minute, { pathname: "/bridge", source: "Bridge", utmCampaign: "bridge" }),
  ]));

  const q = range(1);
  // Both payment and error are attached to the surviving merged session and inherit Session A's attribution!
  expect(await sources(store, q)).toEqual({ Google: { visitors: 1, revenue: 55 } });
  expect((await store.breakdown(q, "utm_campaign", 20)).rows).toEqual([
    expect.objectContaining({ name: "first", visitors: 1, revenue: [{ currency: "USD", total: 55, average: 55, conversions: 1 }] }),
  ]);
  const mergedFunnel = await store.funnel(q, {
    mode: "sequential",
    counting: "sessions",
    windowMinutes: 0,
    steps: [
      { name: "Entry", kind: "page", value: "/entry", match: "exact" },
      { name: "Payment", kind: "event", value: "Payment", match: "exact" },
    ],
  });
  expect(mergedFunnel.steps.map((s) => s.count)).toEqual([1, 1]);
  const errsByEntry = await store.errors({ ...q, filters: [{ dimension: "entry_page", operator: "is", values: ["/entry"] }] }, {});
  expect(errsByEntry.summary.occurrences).toBe(1);

  // Non-merge attributionChanged: delayed earlier pageview updates attached payment after session.last_at.
  await store.ingest(batch([
    event("v-late", "pageview", 10 * minute, { pathname: "/mid", source: "Later", utmCampaign: "later" }),
  ]));
  await store.ingest(batch([
    payment("v-late", 15 * minute, "33.00", { at: at + 11 * minute, visitorIds: ["v-late"] }),
  ]));
  await store.ingest(batch([
    event("v-late", "pageview", 0, { pathname: "/orig", source: "Original", utmCampaign: "orig" }),
  ]));
  expect((await sources(store, q)).Original).toEqual({ visitors: 1, revenue: 33 });
  expect((await store.breakdown(q, "utm_campaign", 20)).rows.find((r) => r.name === "orig")?.revenue?.[0]?.total).toBe(33);
});

test("sessionless payment webhooks work in cross-session funnels, event/goal-filtered trends, has_done isolation, and never emit 0-visitor ghost rows", async () => {
  const store = await openStore();
  const day1 = Date.UTC(2026, 9, 1, 10, 0, 0);
  const day2 = Date.UTC(2026, 9, 2, 10, 0, 0);
  const day30 = Date.UTC(2026, 9, 31, 10, 0, 0);
  const atOffset = (ts: number) => ts - at;

  // Visitor v1 visits /pricing on Day 1, pays 3 hours later (sessionless, same visitor_id), renews 30 days later (sessionless).
  // Customer A (anon-a) has an unattributed Payment on Day 2; Customer B (anon-b) has an unattributed Renewal on Day 2.
  await store.ingest(batch([
    event("v1", "pageview", atOffset(day1), {
      pathname: "/pricing", source: "Google", referrer: "https://www.google.com/search",
      country: "US", region: "California", city: "San Francisco", cityGeonameId: 5391959,
      device: "Desktop", browser: "Chrome", browserVersion: "131", os: "macOS", osVersion: "15",
    }),
    payment("v1", atOffset(day1 + 180 * minute), "49.00", { at: day1 + minute, visitorIds: ["v1"] }),
    payment("v1", atOffset(day30), "49.00", { at: day1 + minute, visitorIds: ["v1"] }, { name: "Renewal" }),
    payment("anon-a", atOffset(day2), "30.00"),
    payment("anon-b", atOffset(day2 + 5 * minute), "20.00", undefined, { name: "Renewal" }),
  ]));

  const qAll: ReportRequest = { ...scope, start: Date.UTC(2026, 9, 1), end: Date.UTC(2026, 10, 2) };
  const qDay2: ReportRequest = { ...scope, start: Date.UTC(2026, 9, 2), end: Date.UTC(2026, 9, 3) };
  const goals: GoalDefinition[] = [
    { id: "g-pay", name: "Payment", kind: "event", value: "Payment" },
    { id: "g-ren", name: "Renewal", kind: "event", value: "Renewal" },
  ];

  // 1. Cross-session visitor funnel includes late sessionless Payment and Renewal!
  const crossFunnel = await store.funnel(qAll, {
    mode: "sequential",
    counting: "visitors",
    crossSession: true,
    windowMinutes: 0,
    steps: [
      { name: "Pricing", kind: "page", value: "/pricing", match: "exact" },
      { name: "Payment", kind: "event", value: "Payment", match: "exact" },
      { name: "Renewal", kind: "event", value: "Renewal", match: "exact" },
    ],
  });
  expect(crossFunnel.steps.map((s) => s.count)).toEqual([1, 1, 1]);
  expect(crossFunnel.steps[1]?.revenue).toEqual([{ currency: "USD", total: 49, average: 49, conversions: 1 }]);
  expect(crossFunnel.steps[2]?.revenue).toEqual([{ currency: "USD", total: 49, average: 49, conversions: 1 }]);
  // Sessionless events never count as a fake "" session in coverage.
  expect(crossFunnel.coverage?.totalSessions).toBe(1);

  // Cross-session journeyCoverage excludes an ambiguous visitor without dropping unrelated visitors' sessionless events.
  const covEvents: JourneyEvent[] = [
    { id: "a1", session: "s1", visitor: "v-amb", time: 1000, sequence: "1", name: "A", page: "/", props: {}, eligible: true, lastAt: 1000, orderQuality: "timestamp-only" },
    { id: "a2", session: "s1", visitor: "v-amb", time: 1000, sequence: "2", name: "B", page: "/", props: {}, eligible: true, lastAt: 1000, orderQuality: "timestamp-only" },
    { id: "a3", session: "", visitor: "v-amb", time: 2000, sequence: "3", name: "Payment", page: "", props: {}, eligible: true, lastAt: 2000 },
    { id: "b1", session: "s2", visitor: "v-ok", time: 1000, sequence: "4", name: "A", page: "/", props: {}, eligible: true, lastAt: 1000 },
    { id: "b2", session: "", visitor: "v-ok", time: 2000, sequence: "5", name: "Payment", page: "", props: {}, eligible: true, lastAt: 2000 },
  ];
  const covFunnel = funnelResult(covEvents, {
    mode: "sequential", counting: "visitors", crossSession: true, windowMinutes: 0,
    steps: [
      { name: "A", kind: "event", value: "A", match: "exact" },
      { name: "Payment", kind: "event", value: "Payment", match: "exact" },
    ],
  }, { ...scope, start: 0, end: 10_000 }, 20_000);
  expect(covFunnel.steps.map((s) => s.count)).toEqual([1, 1]);
  expect(covFunnel.coverage).toEqual({ totalSessions: 2, analyzedSessions: 1, excludedAmbiguousSessions: 1, timestampOnlySessions: 1 });

  // 2. Dashboard overview: unfiltered excludes sessionless visitors/days; event/goal-filtered includes them!
  const unfilteredCard = await store.overviewCard(qAll);
  expect([unfilteredCard.visitors, unfilteredCard.visits, unfilteredCard.pageviews]).toEqual([1, 1, 1]);
  expect(unfilteredCard.series.map((p) => [p.date, p.visitors])).toEqual([["2026-10-01", 1]]);

  const payGoalCard = await store.overviewCard({ ...qAll, goalDefinitions: goals, filters: [{ dimension: "goal", operator: "is", values: ["g-pay"] }] });
  expect(payGoalCard.visitors).toBe(2);
  expect(payGoalCard.events).toBe(2);
  expect(payGoalCard.series.map((p) => [p.date, p.visitors])).toEqual([["2026-10-01", 1], ["2026-10-02", 1]]);

  const payEventCard = await store.overviewCard({ ...qAll, filters: [{ dimension: "event", operator: "is", values: ["Payment"] }] });
  expect(payEventCard.visitors).toBe(2);
  expect(payEventCard.series.map((p) => [p.date, p.visitors])).toEqual([["2026-10-01", 1], ["2026-10-02", 1]]);

  // Negated event filter must NOT inflate human visitors with sessionless payments.
  const negatedCard = await store.overviewCard({ ...qAll, filters: [{ dimension: "event", operator: "is_not", values: ["Signup"] }] });
  expect(negatedCard.visitors).toBe(1);
  expect(negatedCard.series.map((p) => [p.date, p.visitors])).toEqual([["2026-10-01", 1]]);

  // Stats API: unfiltered time:day excludes payment-only days; event:name / event:goal filtered includes them!
  const statsDateRange = ["2026-10-01", "2026-11-01"] as [string, string];
  const statsUnfilteredSeries = await store.statsQuery(scope, { site_id: "shop.test", metrics: ["visitors"], dimensions: ["time:day"], date_range: statsDateRange }, goals);
  expect(statsUnfilteredSeries.results).toEqual([{ dimensions: ["2026-10-01"], metrics: [1] }]);

  const statsEventSeries = await store.statsQuery(scope, {
    site_id: "shop.test", metrics: ["visitors", "events"], dimensions: ["time:day"], date_range: statsDateRange,
    filters: [["is", "event:name", ["Payment"]]],
  }, goals);
  expect(statsEventSeries.results).toEqual([
    { dimensions: ["2026-10-01"], metrics: [1, 1] },
    { dimensions: ["2026-10-02"], metrics: [1, 1] },
  ]);

  const statsGoalSeries = await store.statsQuery(scope, {
    site_id: "shop.test", metrics: ["visitors", "events"], dimensions: ["time:day"], date_range: statsDateRange,
    filters: [["is", "event:goal", ["Payment"]]],
  }, goals);
  expect(statsGoalSeries.results).toEqual([
    { dimensions: ["2026-10-01"], metrics: [1, 1] },
    { dimensions: ["2026-10-02"], metrics: [1, 1] },
  ]);

  // 3. Stats API has_done / has_not_done NEVER cross-match sessionless events across unrelated customers!
  const crossMatch = await store.statsQuery(scope, {
    site_id: "shop.test",
    metrics: ["visitors", "events"],
    date_range: ["2026-10-02", "2026-10-02"],
    filters: [
      ["has_done", ["is", "event:name", ["Payment"]]],
      ["is", "event:name", ["Renewal"]],
    ],
  }, goals);
  expect(crossMatch.results).toEqual([{ dimensions: [], metrics: [0, 0] }]);

  const notDone = await store.statsQuery(scope, {
    site_id: "shop.test",
    metrics: ["visitors", "events"],
    date_range: ["2026-10-02", "2026-10-02"],
    filters: [
      ["has_not_done", ["is", "event:name", ["Payment"]]],
      ["is", "event:name", ["Renewal"]],
    ],
  }, goals);
  expect(notDone.results).toEqual([{ dimensions: [], metrics: [1, 1] }]);

  // 4. Non-revenue breakdowns NEVER emit 0-visitor or empty "" ghost rows for unattributed/sessionless payments.
  const nonRevenueDims = [
    "country", "region", "city", "device", "browser", "browser_version", "os", "os_version",
    "hostname", "referrer", "page", "entry_page", "exit_page",
  ] as const;
  for (const dim of nonRevenueDims) {
    const allRows = (await store.breakdown(qAll, dim, 20)).rows;
    expect(allRows.every((r) => (r.visitors ?? 0) > 0 && r.name !== "")).toBe(true);
    // Payment-only day has zero rows in every non-revenue breakdown.
    expect((await store.breakdown(qDay2, dim, 20)).rows).toEqual([]);
  }
  // Revenue source breakdown STILL reports Unattributed payment revenue.
  expect((await sources(store, qDay2))[UNATTRIBUTED_PAYMENT_SOURCE]).toEqual({ visitors: 0, revenue: 50 });

  // Stats API non-revenue breakdowns also emit zero empty "" 0-visitor ghost rows.
  for (const dim of ["visit:country", "visit:device", "visit:browser", "visit:os", "visit:referrer", "event:page", "event:hostname"] as const) {
    const visitorsOnly = await store.statsQuery(scope, { site_id: "shop.test", metrics: ["visitors"], dimensions: [dim], date_range: statsDateRange }, goals);
    expect(visitorsOnly.results).toHaveLength(1);
    expect(visitorsOnly.results[0]!.dimensions[0]).not.toBe("");
    expect(visitorsOnly.results[0]!.metrics[0]).toBe(1);
  }
  for (const dim of ["visit:country", "visit:device", "visit:browser", "visit:os", "visit:referrer", "event:page"] as const) {
    const withEvents = await store.statsQuery(scope, { site_id: "shop.test", metrics: ["visitors", "events"], dimensions: [dim], date_range: statsDateRange }, goals);
    expect(withEvents.results.some((r) => r.dimensions[0] === "")).toBe(false);
    const withRev = await store.statsQuery(scope, { site_id: "shop.test", metrics: ["visitors", "total_revenue"], dimensions: [dim], date_range: statsDateRange }, goals);
    expect(withRev.results.some((r) => r.dimensions[0] === "")).toBe(false);
  }
});

test("human pageviews with utm_source=Unattributed payment create normal sessions, while legacy unattributed webhook receipts stay non-session", async () => {
  const store = await openStore();
  await store.ingest(batch([
    // Human visitor arriving via ?utm_source=Unattributed+payment (no paymentWebhook, no origin).
    event("human-utm", "pageview", 0, {
      pathname: "/landing",
      source: UNATTRIBUTED_PAYMENT_SOURCE,
      utmSource: UNATTRIBUTED_PAYMENT_SOURCE,
      interactive: true,
    }),
    // Legacy already-queued unattributed payment receipt (no paymentWebhook flag, pathname="", interactive=false).
    event("legacy-pay", "Payment", 5 * minute, {
      pathname: "",
      referrer: "",
      source: UNATTRIBUTED_PAYMENT_SOURCE,
      utmSource: "",
      utmMedium: "",
      utmCampaign: "",
      browser: "",
      os: "",
      device: "",
      country: "",
      interactive: false,
      revenue: { amount: "25.00", currency: "USD" },
    }),
  ]));

  const q = range(1);
  const overview = await store.overviewTotals(q);
  // Human pageview creates a real session (1 visitor, 1 visit, 1 pageview); legacy payment adds $25 without inflating traffic.
  expect([overview.visitors, overview.visits, overview.pageviews]).toEqual([1, 1, 1]);
  expect(overview.revenue).toEqual([{ currency: "USD", total: 25, average: 25, conversions: 1 }]);
  expect((await store.breakdown(q, "page", 20)).rows).toEqual([
    expect.objectContaining({ name: "/landing", visitors: 1, pageviews: 1 }),
  ]);
  expect(await sources(store, q)).toEqual({
    [UNATTRIBUTED_PAYMENT_SOURCE]: { visitors: 1, revenue: 25 },
  });
});
