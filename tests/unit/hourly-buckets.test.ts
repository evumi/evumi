import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Receipt } from "@evumi/shared";
import { AnalyticsStore } from "../../packages/analytics/src/index";
import { comparisonRange, reportRange, seriesPoints, type TimeRange } from "../../apps/web/src/lib/report-range";
import { trendCsv } from "../../packages/ui/src/trend-csv";

// Server hour buckets, dashboard zero filling and the CSV export must agree on
// every DST shape. Pageviews are additive across hours; unique visitors are not.
const dir = mkdtempSync(join(tmpdir(), "evumi-hours-"));
const store = await AnalyticsStore.open(dir, { maxAttached: 1 });
afterAll(async () => { await store.close(); rmSync(dir, { recursive: true, force: true }); });
let sequence = 0;
function event(teamId: string, receivedAt: number): Receipt {
  const visitorId = `v${++sequence}`;
  return { id: crypto.randomUUID(), sequence: String(sequence), receivedAt, teamId, siteId: "site", visitorId, previousVisitorId: visitorId,
    name: "pageview", hostname: "example.test", pathname: "/", referrer: "", source: "", props: {}, interactive: true, scrollDepth: null,
    engagementTime: 0, trackerVersion: 1, utmSource: "", utmMedium: "", utmCampaign: "", utmContent: "", utmTerm: "",
    browser: "", os: "", device: "", country: "", revenue: null };
}
const empty = { visitors: 0, pageviews: 0, visits: 0, viewsPerVisit: null, bounceRate: null, visitDuration: null };
async function chart(teamId: string, timezone: string, range: TimeRange, times: number[]) {
  for (let i = 0; i < times.length; i += 100)
    await store.ingest({ id: crypto.randomUUID(), teamId, events: times.slice(i, i + 100).map((t) => event(teamId, t)) });
  const overview = await store.overview({ teamId, siteId: "site", timezone, start: range.start, end: range.end, interval: "hour", includeImported: false });
  const points = seriesPoints(overview.series, range, timezone, empty);
  const inRange = times.filter((t) => t >= range.start && t < range.end).length;
  expect(overview.pageviews).toBe(inRange);
  // No returned row may disappear during zero filling, and the chart sums to the raw total.
  for (const row of overview.series) expect(points.some((p) => p.date === row.date)).toBe(true);
  expect(points.reduce((sum, p) => sum + (p.pageviews ?? 0), 0)).toBe(inRange);
  for (const p of points) expect(p.visitors ?? 0).toBeLessThanOrEqual(overview.visitors ?? 0);
  // CSV has one row per chart point and unambiguous timestamps.
  const csv = trendCsv(points.map((p) => ({ ...p, comparison: null })), "pageviews", "Pageviews", timezone, false).split("\r\n").slice(1);
  expect(csv).toHaveLength(points.length);
  expect(new Set(csv.map((line) => line.split(",")[0])).size).toBe(points.length);
  return points.filter((p) => p.pageviews).map((p) => [new Date(Number(p.date)).toISOString().slice(11, 16), p.pageviews]);
}
const z = (iso: string) => Date.parse(iso);
const every = (from: string, to: string, minutes: number) => {
  const out: number[] = [];
  for (let t = z(from); t < z(to); t += minutes * 60_000) out.push(t);
  return out;
};

test("fall-back: the two local 01:15 events stay in separate buckets", async () => {
  expect(await chart("ny-fall", "America/New_York", { start: z("2026-11-01T04:00:00Z"), end: z("2026-11-01T08:00:00Z"), interval: "hour" },
    [z("2026-11-01T05:15:00Z"), z("2026-11-01T06:15:00Z")])).toEqual([["05:00", 1], ["06:00", 1]]);
});

test("half-hour spring-forward: no event disappears from the chart", async () => {
  expect(await chart("lhi-spring", "Australia/Lord_Howe", { start: z("2026-10-03T13:30:00Z"), end: z("2026-10-03T18:00:00Z"), interval: "hour" },
    [z("2026-10-03T14:15:00Z"), z("2026-10-03T15:45:00Z"), z("2026-10-03T16:15:00Z")])).toEqual([["13:30", 1], ["15:30", 1], ["16:00", 1]]);
});

const cases: [string, string, string, number][] = [
    ["America/New_York", "2026-11-01", "2026-11-01T03:00:00Z", 26],
    ["America/New_York", "2026-03-08", "2026-03-08T04:00:00Z", 24],
    ["Australia/Lord_Howe", "2026-10-04", "2026-10-03T12:00:00Z", 26],
    ["Australia/Lord_Howe", "2027-04-04", "2027-04-03T12:00:00Z", 26],
    ["Asia/Kolkata", "2026-10-14", "2026-10-13T18:00:00Z", 26],
    ["Asia/Kathmandu", "2026-10-14", "2026-10-13T18:00:00Z", 26],
    ["Asia/Shanghai", "2026-10-14", "2026-10-13T15:00:00Z", 26],
];
// Each timezone gets its own deadline; 21 real DuckDB charts must not share Bun's default 5 seconds.
for (const [timezone, day, from, hours] of cases) {
  test(`${timezone} ${day}: daily, comparison and rolling 24-hour totals agree`, async () => {
    const team = `${timezone}-${day}`, times = every(from, new Date(z(from) + hours * 3_600_000).toISOString(), 11);
    const today = reportRange({ period: "custom", from: day, to: day }, z(from) + 72 * 3_600_000, timezone);
    await chart(team, timezone, { ...today, interval: "hour" }, times);
    const previous = comparisonRange({ period: "custom", from: day, to: day, comparison: "previous_period" }, today, timezone)!;
    await chart(team + "-prev", timezone, { ...previous, interval: "hour" }, every(new Date(previous.start - 3_600_000).toISOString(), new Date(previous.end + 3_600_000).toISOString(), 13));
    const rolling = reportRange({ period: "24h" }, z(from) + 20 * 3_600_000 + 47 * 60_000, timezone);
    await chart(team + "-24h", timezone, rolling, times);
  }, 15_000);
}
