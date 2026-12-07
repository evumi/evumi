import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsStore } from "./index";
import type { BotReceipt } from "@evumi/shared";

test("bot data is idempotent, isolated from human metrics and tenant scoped, with search and pagination", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-bot-db-"));
  let db = await AnalyticsStore.open(dir, { maxAttached: 1 });
  const now = Date.now(),
    q = {
      teamId: "team",
      siteId: "site",
      timezone: "UTC",
      start: now - 3600000,
      end: now + 1000,
    };
  const event = (n: number): BotReceipt => ({
    id: crypto.randomUUID(),
    teamId: q.teamId,
    siteId: q.siteId,
    receivedAt: now,
    name: "pageview",
    hostname: "example.test",
    pathname: `/page/${n}`,
    bot: "GPTBot",
    category: "crawler",
    detector: "both",
  });
  const events = Array.from({ length: 30 }, (_, i) => event(i));
  const batch = { id: crypto.randomUUID(), teamId: q.teamId, events };
  try {
    await db.ingestBots(batch);
    await db.ingestBots(batch);
    expect((await db.overview(q)).events).toBe(0);
    expect((await db.overview(q)).visits).toBe(0);
    const first = await db.bots(q);
    expect(first.events).toBe(30);
    expect(first.counted).toBe(0);
    expect(first.rows[0]!.detector).toBe("both");
    expect(first.total).toBe(30);
    expect(first.rows).toHaveLength(25);
    expect(first.hasMore).toBe(true);
    const second = await db.bots(q, "", 25);
    expect(second.rows).toHaveLength(5);
    expect(second.hasMore).toBe(false);
    expect(
      new Set([...first.rows, ...second.rows].map((r) => r.pathname)).size,
    ).toBe(30);
    const all = await db.bots(q, "", 0, 100);
    expect(all.rows).toHaveLength(30);
    expect(all.hasMore).toBe(false);
    const one = await db.bots(q, "", 1, 1);
    expect(one.rows).toEqual(all.rows.slice(1, 2));
    expect(one).toMatchObject({ events: 30, total: 30, hasMore: true });
    const twenty = await db.bots(q, "", 0, 20), tail = await db.bots(q, "", 20, 20);
    expect(twenty.rows).toHaveLength(20);
    expect(twenty.hasMore).toBe(true);
    expect(tail.rows).toHaveLength(10);
    expect(tail.hasMore).toBe(false);
    expect([...twenty.rows, ...tail.rows]).toEqual(all.rows);
    expect(await db.bots(q, "", 30, 1)).toMatchObject({ rows: [], hasMore: false, total: 30 });
    for (const limit of [0, -1, 101, 1.5, NaN, Infinity, "1", null])
      await expect(db.bots(q, "", 0, limit as number)).rejects.toThrow("limit");
    expect((await db.bots(q, "/page/29", 0, 1)).events).toBe(1);
    expect((await db.bots({ ...q, siteId: "other" })).events).toBe(0);
    expect((await db.bots({ ...q, teamId: "other" })).events).toBe(0);
    await db.ingestBots({
      ...batch,
      id: crypto.randomUUID(),
      events: [{ ...event(100), receivedAt: now - 31 * 86400000 }],
    });
    expect((await db.bots({ ...q, start: now - 40 * 86400000 })).events).toBe(
      30,
    );
    await expect(db.bots(q, "", -1)).rejects.toThrow();
    await db.ingestBots({ ...batch, id: crypto.randomUUID(), events: [{ ...event(200), bot: "isbot: sogou", category: "automation", detector: "isbot" }] });
    const compared = await db.bots(q, "isbot");
    expect(compared).toMatchObject({ events: 1, counted: 1 });
    expect(compared.rows[0]).toMatchObject({ bot: "isbot: sogou", detector: "isbot" });
    await expect(db.ingestBots({ ...batch, id: crypto.randomUUID(), events: [{ ...event(201), detector: "unknown" as never }] })).rejects.toThrow();
    await db.close();
    db = await AnalyticsStore.open(dir);
    await db.ingestBots(batch);
    expect((await db.bots(q)).events).toBe(31);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// The exact statement the previous release's analytics service runs (positional insert).
const previousReleaseInsert = (db: string) => `INSERT INTO ${db}.bot_events
      SELECT e.id,e.siteId,e.receivedAt,e.name,e.hostname,e.pathname,e.bot,e.category
      FROM (SELECT unnest(from_json(?, '[{"id":"VARCHAR","siteId":"VARCHAR","receivedAt":"BIGINT","name":"VARCHAR","hostname":"VARCHAR","pathname":"VARCHAR","bot":"VARCHAR","category":"VARCHAR"}]')) AS e)
      ON CONFLICT DO NOTHING`;

test("bot batches from the previous release, mixed batches, replays and rollbacks stay compatible", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-bot-compat-"));
  const db = await AnalyticsStore.open(dir, { maxAttached: 1 });
  const now = Date.now(), q = { teamId: "team", siteId: "site", timezone: "UTC", start: now - 3600000, end: now + 1000 };
  const fields = (id: string, bot = "Googlebot") => ({ id, teamId: "team", siteId: "site", receivedAt: now, name: "pageview", hostname: "example.test", pathname: `/${id}`, bot, category: "crawler" as const });
  try {
    // Serialized exactly as the previous release's collector wrote it to evumi-bots-v1: no detector.
    const previous = JSON.stringify({ id: "old-batch", teamId: "team", events: [fields("old-1"), fields("old-2")] });
    expect(JSON.parse(previous).events[0]).not.toHaveProperty("detector");
    await db.ingestBots(JSON.parse(previous));
    // A batch that mixes both shapes, as a backlog drains across a rolling deployment.
    const mixed = { id: "mixed", teamId: "team", events: [{ ...fields("old-3") }, { ...fields("new-1"), detector: "both" as const }, { ...fields("new-2", "isbot: sogou"), category: "automation" as const, detector: "isbot" as const }] };
    await db.ingestBots(mixed);
    // A redelivery after a lost acknowledgement does not duplicate rows or detectors.
    await db.ingestBots(JSON.parse(previous));
    await db.ingestBots(mixed);
    const report = await db.bots(q);
    expect(report).toMatchObject({ events: 5, counted: 1 });
    const byPath = Object.fromEntries(report.rows.map((r) => [r.pathname, r.detector]));
    expect(byPath).toEqual({ "/old-1": "", "/old-2": "", "/old-3": "", "/new-1": "both", "/new-2": "isbot" });
    // Supplied values outside the protocol are still rejected, and nothing from that batch is stored.
    for (const detector of ["unknown", "", null, 1])
      await expect(db.ingestBots({ id: crypto.randomUUID(), teamId: "team", events: [{ ...fields("bad-ok"), detector: "both" }, { ...fields(`bad-${String(detector)}`), detector: detector as never }] })).rejects.toThrow("Invalid bot batch");
    expect((await db.bots(q)).events).toBe(5);
    // Rollback: the previous release's analytics service still inserts into the current table,
    // and a new collector's payload (with detector) is accepted by that previous consumer.
    await (db as any).serial(async () => {
      const alias = await (db as any).catalog("team");
      await (db as any).connection.run(previousReleaseInsert(alias), [JSON.stringify([{ ...fields("rollback-1"), detector: "plausible" }])]);
    });
    const after = await db.bots(q);
    expect(after.events).toBe(6);
    expect(after.rows.find((r) => r.pathname === "/rollback-1")?.detector).toBe("");
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bot reports filter by category server-side with accurate totals, pagination and validation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-bot-category-"));
  const db = await AnalyticsStore.open(dir, { maxAttached: 1 });
  const now = Date.now(),
    q = {
      teamId: "team",
      siteId: "site",
      timezone: "UTC",
      start: now - 3600000,
      end: now + 1000,
    };
  const make = (
    id: string,
    bot: string,
    category: BotReceipt["category"],
    detector: BotReceipt["detector"] = "both",
  ): BotReceipt => ({
    id,
    teamId: q.teamId,
    siteId: q.siteId,
    receivedAt: now,
    name: "pageview",
    hostname: "example.test",
    pathname: `/${id}`,
    bot,
    category,
    detector,
  });
  try {
    await db.ingestBots({
      id: "cat-batch",
      teamId: q.teamId,
      events: [
        make("ai-1", "GPTBot", "ai_crawler"),
        make("ai-2", "ClaudeBot", "ai_crawler"),
        make("ai-3", "PerplexityBot", "ai_crawler"),
        make("crawl-1", "Googlebot", "crawler"),
        make("auto-1", "HeadlessChrome", "automation", "isbot"),
        make("prev-1", "Slackbot", "preview"),
      ],
    });
    const aiPage1 = await db.bots(q, "", 0, 2, "ai_crawler");
    expect(aiPage1).toMatchObject({ total: 3, events: 3, counted: 0, hasMore: true });
    expect(aiPage1.rows).toHaveLength(2);
    expect(aiPage1.rows.every((r) => r.category === "ai_crawler")).toBe(true);

    const aiPage2 = await db.bots(q, "", 2, 2, "ai_crawler");
    expect(aiPage2).toMatchObject({ total: 3, events: 3, counted: 0, hasMore: false });
    expect(aiPage2.rows).toHaveLength(1);

    const aiSearch = await db.bots(q, "claude", 0, 25, "ai_crawler");
    expect(aiSearch).toMatchObject({ total: 1, events: 1, hasMore: false });
    expect(aiSearch.rows[0]?.bot).toBe("ClaudeBot");

    const autoOnly = await db.bots(q, "", 0, 25, "automation");
    expect(autoOnly).toMatchObject({ total: 1, events: 1, counted: 1, hasMore: false });

    for (const bad of ["unknown", "", null, 123]) {
      await expect(db.bots(q, "", 0, 25, bad as never)).rejects.toThrow("category");
    }
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
