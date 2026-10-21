import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsStore } from "./index";
import type { Receipt, ReportRequest } from "@evumi/shared";

const stores: AnalyticsStore[] = [], dirs: string[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const start = Date.UTC(2026, 9, 1), at = start + 86400000;
const q: ReportRequest = { teamId: "breakdown-team", siteId: "breakdown-site", timezone: "Asia/Shanghai", start, end: at + 86400000 };
async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "evumi-breakdown-")); dirs.push(dir);
  const store = await AnalyticsStore.open(join(dir, "db")); stores.push(store);
  return { store, dir };
}
function event(visitor: string, browser: string, seconds: number, overrides: Partial<Receipt> = {}): Receipt {
  return { id: crypto.randomUUID(), sequence: String(seconds + 1), receivedAt: at + seconds * 1000,
    teamId: q.teamId, siteId: q.siteId, visitorId: visitor, previousVisitorId: "previous-" + visitor,
    name: "pageview", hostname: "breakdown.test", pathname: "/", props: {}, interactive: true,
    referrer: "", source: "", utmSource: "", utmMedium: "", utmCampaign: "", utmContent: "", utmTerm: "",
    browser, os: "Android", device: "Mobile", country: "US", scrollDepth: null, engagementTime: 0,
    revenue: null, trackerVersion: 1, ...overrides };
}
test("browser details use sessions, not pageviews, for bounce and duration; filters and tenants stay isolated", async () => {
  const { store } = await fixture();
  await store.ingest({ id: "browsers", teamId: q.teamId, events: [
    event("a", "Chrome", 0), event("a", "Chrome", 30), event("a", "Chrome", 60),
    event("b", "Chrome", 0), event("c", "Safari", 0), event("c", "Safari", 120),
    event("other", "Chrome", 0, { siteId: "other-site" }),
    event("outside-range", "Chrome", 0, { receivedAt: q.end }),
  ] });
  const rows = (await store.breakdown(q, "browser")).rows;
  expect(rows).toMatchObject([
    { name: "Chrome", visitors: 2, pageviews: 4, bounceRate: 50, visitDuration: 30 },
    { name: "Safari", visitors: 1, pageviews: 2, bounceRate: 0, visitDuration: 120 },
  ]);
  const filtered = { ...q, filters: [{ dimension: "browser" as const, operator: "is" as const, values: ["Safari"] }] };
  expect((await store.breakdown(filtered, "browser")).rows).toMatchObject([{ name: "Safari", bounceRate: 0, visitDuration: 120 }]);
  expect((await store.breakdown({ ...q, teamId: "other-team" }, "browser")).rows).toEqual([]);
  for (const dimension of ["os", "device"] as const) {
    const row = (await store.breakdown(q, dimension)).rows[0]!;
    expect(row.bounceRate).toBeCloseTo(100 / 3);
    expect(row.visitDuration).toBe(60);
  }
  for (const order of [{ sort: 'visitors; DROP TABLE events' }, { direction: 'desc; --' }, { sort: [] }])
    await expect(store.breakdown(q, "browser", 9, "", 0, order)).rejects.toThrow("Invalid breakdown sort");
  await expect(store.breakdown(q, "event", 9, "", 0, { sort: "bounceRate" })).rejects.toThrow("Invalid breakdown sort");
});

test("server sorting precedes pagination, supports both directions and search, with stable ties", async () => {
  const { store } = await fixture();
  const events = Array.from({ length: 105 }, (_, i) => [event(`v${i}`, `Browser ${String(i).padStart(3, "0")}`, 0), event(`v${i}`, `Browser ${String(i).padStart(3, "0")}`, i + 1)]).flat();
  for (let offset = 0; offset < events.length; offset += 128)
    await store.ingest({ id: "many-browsers-" + offset, teamId: q.teamId, events: events.slice(offset, offset + 128) });
  const first = await store.breakdown(q, "browser", 100, "", 0, { sort: "visitDuration", direction: "desc" });
  expect(first.hasMore).toBe(true);
  expect(first.rows[0]?.name).toBe("Browser 104");
  const next = await store.breakdown(q, "browser", 100, "", 100, { sort: "visitDuration", direction: "desc" });
  expect(next.hasMore).toBe(false); expect(next.rows.map(r => r.name)).toEqual(["Browser 004", "Browser 003", "Browser 002", "Browser 001", "Browser 000"]);
  expect((await store.breakdown(q, "browser", 1, "", 0, { sort: "visitDuration", direction: "asc" })).rows[0]?.name).toBe("Browser 000");
  expect((await store.breakdown(q, "browser", 2, "browser 10", 1, { sort: "name", direction: "desc" })).rows.map(r => r.name)).toEqual(["Browser 103", "Browser 102"]);
  expect((await store.breakdown(q, "browser", 2, "", 1, { sort: "visitors", direction: "asc" })).rows.map(r => r.name)).toEqual(["Browser 001", "Browser 002"]);
});

test("imported browser metrics combine weighted counts before sorting, and missing metrics stay null and sort last", async () => {
  const { store, dir } = await fixture();
  const filename = "imported_browsers_20261001_20261001.csv", path = join(dir, filename);
  writeFileSync(path, 'date,browser,visitors,visits,pageviews,bounces,visit_duration\n2026-10-01,Chrome,10,10,20,8,600\n2026-10-01,Safari,1,1,1,1,10\n');
  await store.stageImport({ id: "browser-history", teamId: q.teamId, siteId: q.siteId, source: "plausible-csv", timezone: "UTC" }, [{ filename, path }]);
  await store.publishImport(q.teamId, q.siteId, "browser-history");
  await store.ingest({ id: "native-browser", teamId: q.teamId, events: [event("a", "Chrome", 0), event("a", "Chrome", 60), event("b", "Firefox", 0)] });
  const scope = { ...q, timezone: "UTC", interval: "hour" as const };
  const sorted = await store.breakdown(scope, "browser", 1, "", 1, { sort: "bounceRate", direction: "desc" });
  expect(sorted.rows[0]?.name).toBe("Safari"); // Firefox and Safari tie at 100%; name breaks the tie.
  const chrome = (await store.breakdown(scope, "browser", 9, "Chrome")).rows[0]!;
  expect(chrome).toMatchObject({ visitors: 11, visitDuration: 60 }); expect(chrome.bounceRate).toBeCloseTo(800 / 11);
  expect((await store.breakdown({ ...scope, includeImported: false }, "browser", 9, "Chrome")).rows[0]).toMatchObject({ visitors: 1, bounceRate: 0, visitDuration: 60 });
  await store.revokeImport(q.teamId, q.siteId, "browser-history");
  writeFileSync(path, 'date,browser,visitors\n2026-10-01,Chrome,10\n');
  await store.stageImport({ id: "missing-browser-metrics", teamId: q.teamId, siteId: q.siteId, source: "plausible-csv", timezone: "UTC" }, [{ filename, path }]);
  await store.publishImport(q.teamId, q.siteId, "missing-browser-metrics");
  for (const direction of ["asc", "desc"] as const) {
    const result = await store.breakdown(scope, "browser", 9, "", 0, { sort: "visitDuration", direction });
    expect(result.rows.at(-1)).toMatchObject({ name: "Chrome", bounceRate: null, visitDuration: null });
  }
});
