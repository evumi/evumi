import { test, expect } from "bun:test";
import { Queue } from "bullmq";
import { BotQueue, botWorker, redis } from "./index";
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
      for (let i = 0; i < 8; i++)
        expect(await queue.enqueue([event("team-a")])).toBe(true);
      expect(await queue.enqueue([event("team-a")])).toBe(false);
      expect(await queue.enqueue([event("team-b")])).toBe(true);
      expect(seen).toHaveLength(0);
      expect((await queue.status()).pending).toBe(9);
      expect((await queue.status()).queues).toBe(2);
      busy = false;
      const end = Date.now() + 20000;
      while (Date.now() < end && (await queue.status()).pending)
        await Bun.sleep(100);
      expect(seen).toHaveLength(9);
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
