import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Site } from "@evumi/shared";
import { statsDayStart } from "@evumi/shared";
import { assertDemoSite, demoMinute, minuteMs } from "../../scripts/demo-refresh/generator";
import { DemoCheckpoint } from "../../scripts/demo-refresh/checkpoint";

const site: Site = { id: "demo", teamId: "demo-team", domain: "demo.evumi.test", name: "Demo", timezone: "Asia/Shanghai", createdAt: 1, isDemo: true, isPublic: true };
const start = statsDayStart("2026-10-16", site.timezone);

test("continuous demo refuses business sites and requires the explicit public demo marker", () => {
  expect(() => assertDemoSite(site, site.id)).not.toThrow();
  for (const change of [{ domain: "douni.one" }, { id: "other" }, { isDemo: false }, { isPublic: false }])
    expect(() => assertDemoSite({ ...site, ...change }, site.id)).toThrow("Only the explicitly");
});

test("minute windows are stable, non-overlapping, bounded and contain coherent demo journeys", () => {
  const events = Array.from({ length: 1440 }, (_, i) => {
    const time = start + i * minuteMs, batch = demoMinute(site, time);
    expect(batch).toEqual(demoMinute(site, time));
    expect(batch.every(e => e.receivedAt >= time && e.receivedAt < time + minuteMs && e.teamId === site.teamId && e.siteId === site.id && e.props.demo === "true")).toBe(true);
    return batch;
  }).flat();
  expect(new Set(events.map(e => e.id)).size).toBe(events.length);
  expect(events.length).toBeGreaterThan(500);
  expect(events.length).toBeLessThan(4000);
  expect(new Set(events.map(e => e.country)).size).toBeGreaterThan(8);
  expect(new Set(events.map(e => e.browser)).size).toBeGreaterThan(10);
  for (const name of ["Signup", "Create project", "Purchase", "Download report", "engagement"])
    expect(events.some(e => e.name === name)).toBe(true);
  for (const id of new Set(events.map(e => e.visitorId))) {
    const journey = events.filter(e => e.visitorId === id);
    expect(new Set(journey.map(e => e.country + e.browser + e.os)).size).toBe(1);
    const signup = journey.find(e => e.name === "Signup"), purchase = journey.find(e => e.name === "Purchase");
    if (purchase) expect(signup!.receivedAt).toBeLessThan(purchase.receivedAt);
  }
});

test("queue failure or crash replays the saved receipts without allocating new sequences or double counting", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE sites(id TEXT PRIMARY KEY); INSERT INTO sites VALUES ('demo'); CREATE TABLE counters(name TEXT PRIMARY KEY,value INTEGER); INSERT INTO counters VALUES ('ingress',100); CREATE TABLE demo_datasets(site_id TEXT PRIMARY KEY,event_count INTEGER); INSERT INTO demo_datasets VALUES ('demo',42)");
  try {
    const checkpoint = new DemoCheckpoint(db, site.id, start);
    const first = checkpoint.prepare(time => demoMinute(site, time));
    expect(first.events.length).toBeGreaterThan(0);
    expect(first.events[0]!.sequence).toBe("101");
    // Simulate restart after acceptance but before checkpoint completion.
    const restarted = new DemoCheckpoint(db, site.id, start + 86400_000);
    expect(restarted.prepare(() => { throw new Error("must reuse outbox"); })).toEqual(first);
    restarted.complete(first.minute, first.events.length);
    restarted.complete(first.minute, first.events.length);
    expect(restarted.state().next_minute).toBe(start + minuteMs);
    expect(db.query("SELECT event_count FROM demo_datasets").get()).toEqual({ event_count: 42 + first.events.length });
    const next = restarted.prepare(time => demoMinute(site, time));
    expect(next.minute).toBe(start + minuteMs);
    expect(next.events.every(e => Number(e.sequence) > 100 + first.events.length)).toBe(true);
  } finally { db.close(); }
});
