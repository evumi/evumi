import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UNATTRIBUTED_PAYMENT_SOURCE, type Receipt, type ReportRequest } from "@evumi/shared";
import { AnalyticsStore } from "./index";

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
    browser: "", os: "", device: "", country: "", props: { provider: "stripe" }, revenue: { amount, currency: "USD" },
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
  // Each late payment is its own visit by the same visitor; the visitor is not counted again.
  const overview = await store.overviewTotals(range());
  expect(overview.visitors).toBe(2);
  expect(overview.visits).toBe(4);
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
  expect(bySource[UNATTRIBUTED_PAYMENT_SOURCE]).toEqual({ visitors: 2, revenue: 35 });
  const overview = await store.overviewTotals(range());
  expect(overview.revenue).toEqual([{ currency: "USD", total: 35, average: 17.5, conversions: 2 }]);
  // Documented limit: each unattributed payment is a visit by its own anonymous visitor, and the
  // channel report, which knows no such channel, files the labelled source under Referral.
  expect([overview.visitors, overview.visits]).toEqual([3, 3]);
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
});
