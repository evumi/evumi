import { test, expect } from "bun:test";
import { Queue } from "bullmq";
import { BotQueue, BOT_QUEUE_CAPACITY, botWorker, redis } from "./index";
import type { BotReceipt } from "@evumi/shared";
const url = process.env.EVUMI_QUEUE_TEST_REDIS;
if (url && !/^redis:\/\/(127\.0\.0\.1|localhost):\d+\/\d+$/.test(url))
  throw new Error("Isolated local Redis required");
test.skipIf(!url)(
  "bots use separate bounded team queues and wait while normal traffic is pending",
  async () => {
    const prefix = `evumi-bot-test-${crypto.randomUUID()}`,
      queue = new BotQueue(url!, prefix);
    const event = (teamId: string): BotReceipt => ({
      id: crypto.randomUUID(),
      teamId,
      siteId: "site",
      receivedAt: Date.now(),
      name: "pageview",
      hostname: "example.test",
      pathname: "/",
      bot: "GPTBot",
      category: "crawler",
      detector: "both",
    });
    let busy = true;
    const seen: BotReceipt[] = [];
    const worker = botWorker(
      url!,
      async (batch) => {
        seen.push(...batch.events);
      },
      async () => busy,
      prefix,
    );
    try {
      for (let i = 0; i < BOT_QUEUE_CAPACITY; i++)
        expect(await queue.enqueue([event("team-a")])).toBe(true);
      expect(await queue.enqueue([event("team-a")])).toBe(false);
      expect(await queue.enqueue([event("team-b")])).toBe(true);
      expect(seen).toHaveLength(0);
      expect((await queue.status()).pending).toBe(BOT_QUEUE_CAPACITY + 1);
      expect((await queue.status()).queues).toBe(2);
      busy = false;
      const end = Date.now() + 20000;
      while (Date.now() < end && (await queue.status()).pending)
        await Bun.sleep(100);
      expect(seen).toHaveLength(BOT_QUEUE_CAPACITY + 1);
      expect((await queue.status()).pending).toBe(0);
    } finally {
      await worker.close();
      await queue.close();
      const c = redis(url!, true),
        names = await c.zrange(`${prefix}:queues`, 0, -1);
      for (const name of [...names, `${prefix}-legacy`]) {
        const q = new Queue(name, { connection: c });
        await q.obliterate({ force: true });
        await c.del(q.toKey("ingest-order"), q.toKey("ingest-members"));
        await q.close();
      }
      await c.del(`${prefix}:queues`, `${prefix}:partitions`);
      await c.quit();
    }
  },
  45000,
);

test.skipIf(!url)(
  "a rolling deployment drains previous-release bot messages through the new consumer without pausing",
  async () => {
    const { AnalyticsStore } = await import("../../analytics/src/index");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const prefix = `evumi-bot-compat-${crypto.randomUUID()}`, dir = mkdtempSync(join(tmpdir(), "evumi-bot-queue-"));
    const store = await AnalyticsStore.open(dir, { maxAttached: 1 });
    const queue = new BotQueue(url!, prefix);
    const event = (path: string, detector?: BotReceipt["detector"]): BotReceipt => ({
      id: crypto.randomUUID(), teamId: "team-a", siteId: "site", receivedAt: Date.now(), name: "pageview",
      hostname: "example.test", pathname: path, bot: "GPTBot", category: "crawler", ...(detector ? { detector } : {}),
    });
    let attempts = 0;
    let worker: ReturnType<typeof botWorker> | undefined;
    try {
      // 1. The previous collector buffered messages without a detector before the upgrade.
      expect(await queue.enqueue([event("/old-1"), event("/old-2")])).toBe(true);
      // 2. The new consumer starts. Its first attempt is deferred (normal traffic has priority),
      //    which must retry rather than fail or pause the queue.
      worker = botWorker(url!, (batch) => store.ingestBots(batch), async () => attempts++ === 0, prefix);
      // 3. The new collector adds messages, including one batch with both shapes.
      expect(await queue.enqueue([event("/new-1", "both"), event("/old-3")])).toBe(true);
      const end = Date.now() + 30000;
      while (Date.now() < end && (await queue.status()).pending) await Bun.sleep(100);
      const status = await queue.status();
      expect(status).toMatchObject({ pending: 0, failed: 0, blockedQueues: 0 });
      expect(attempts).toBeGreaterThan(1);
      const report = await store.bots({ teamId: "team-a", siteId: "site", timezone: "UTC", start: Date.now() - 3600000, end: Date.now() + 1000 });
      expect(Object.fromEntries(report.rows.map((r) => [r.pathname, r.detector]))).toEqual({ "/old-1": "", "/old-2": "", "/old-3": "", "/new-1": "both" });
    } finally {
      await worker?.close();
      await queue.close();
      await store.close();
      rmSync(dir, { recursive: true, force: true });
      const c = redis(url!, true), names = await c.zrange(`${prefix}:queues`, 0, -1);
      for (const name of [...names, `${prefix}-legacy`]) {
        const q = new Queue(name, { connection: c });
        await q.obliterate({ force: true });
        await c.del(q.toKey("ingest-order"), q.toKey("ingest-members"));
        await q.close();
      }
      await c.del(`${prefix}:queues`, `${prefix}:partitions`);
      await c.quit();
    }
  },
  60000,
);
