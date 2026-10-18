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
    expect((await db.bots(q, "/page/29")).events).toBe(1);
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
