import { afterEach, expect, test } from "bun:test";
import { Queue } from "bullmq";
import type { Receipt } from "@evumi/shared";
import { IngestQueue, ingestWorker, OrderedIngestQueue, redis } from "./index";
import { teamPartition, teamQueueName } from "./teams";

const url = process.env.EVUMI_QUEUE_TEST_REDIS;
if (url && !/^redis:\/\/(127\.0\.0\.1|localhost):\d+\/\d+$/.test(url))
  throw new Error("Local isolated Redis URL required");
const integration = test.skipIf(!url);
integration(
  "multi-domain fan-out rejects atomically when one team has no capacity",
  async () => {
    const { queue, consumer } = fixture({ capacity: 1 });
    await queue.enqueue([event("full")]);
    await expect(
      queue.enqueue([event("empty"), event("full")]),
    ).rejects.toThrow();
    expect((await queue.teamStatus("empty")).partitions[0]?.pending).toBe(0);
    expect((await queue.teamStatus("full")).partitions[0]?.pending).toBe(1);
    const seen: string[] = [];
    consumer(async (batch) => {
      seen.push(batch.teamId);
    });
    await eventually(async () => (await queue.status()).pending === 0);
    await queue.enqueue([event("empty"), event("full")]);
    await eventually(async () => (await queue.status()).pending === 0);
    expect(seen.filter((t) => t === "empty")).toHaveLength(1);
    expect(seen.filter((t) => t === "full")).toHaveLength(2);
  },
);
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const event = (teamId: string, siteId = "site", sequence = 1) =>
  ({
    id: crypto.randomUUID(),
    teamId,
    siteId,
    sequence: String(sequence),
  }) as Receipt;
async function eventually(predicate: () => Promise<unknown>, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await predicate()) return;
    await Bun.sleep(25);
  }
  throw new Error("Timed out waiting for team queue");
}
function fixture(extra: Record<string, number> = {}) {
  const namespace = `evumi-teams-test-${crypto.randomUUID()}`;
  const options = {
    namespace,
    legacyName: `${namespace}-legacy`,
    pollMs: 20,
    quantumMs: 80,
    retryDelay: 30,
    ...extra,
  };
  const queue = new IngestQueue(url!, options);
  cleanup.push(async () => {
    await queue.close();
    const connection = redis(url!, true);
    const names = await connection.zrange(`${namespace}:queues`, 0, -1);
    for (const name of [...names, options.legacyName]) {
      const q = new Queue(name, { connection });
      await q.obliterate({ force: true });
      await connection.del(q.toKey("ingest-order"), q.toKey("ingest-members"));
      await q.close();
    }
    await connection.del(`${namespace}:queues`, `${namespace}:partitions`);
    await connection.quit();
  });
  const consumer = (consume: Parameters<typeof ingestWorker<Receipt>>[1]) => {
    const worker = ingestWorker(url!, consume, options);
    cleanup.push(() => worker.close());
    return worker;
  };
  return { queue, options, consumer };
}

integration(
  "a failed team retains its head while other teams ingest and recover independently",
  async () => {
    const { queue, consumer } = fixture({ maxWorkers: 1, attempts: 1 });
    for (const team of ["broken", "healthy"])
      for (let i = 1; i <= 3; i++)
        await queue.enqueue([event(team, "site", i)]);
    let broken = true;
    const seen: Record<string, string[]> = {};
    consumer(async (batch) => {
      if (batch.teamId === "broken" && broken)
        throw new Error("Injected team storage failure");
      (seen[batch.teamId] ||= []).push(...batch.events.map((e) => e.sequence));
    });
    await eventually(
      async () =>
        seen.healthy?.length === 3 &&
        (await queue.status()).blockedQueues === 1,
    );
    expect(seen.broken).toBeUndefined();
    expect(await queue.status()).toMatchObject({
      blockedQueues: 1,
      pending: 3,
    });
    // A blocked team is reported by status(), but does not take the API out of service.
    await expect(queue.health()).resolves.toBeUndefined();
    await queue.enqueue([event("broken", "site", 4)]);
    expect((await queue.teamStatus("broken")).partitions[0]?.pending).toBe(4);
    await queue.enqueue([event("healthy", "site", 4)]);
    await eventually(async () => seen.healthy?.length === 4);
    broken = false;
    expect(await queue.retryFailed("broken")).toEqual({ retried: 1 });
    await eventually(async () => (await queue.status()).pending === 0);
    expect(seen.broken).toEqual(["1", "2", "3", "4"]);
  },
  20000,
);

integration(
  "team capacity is independent and a single worker rotates between busy teams",
  async () => {
    const { queue, consumer } = fixture({ maxWorkers: 1, capacity: 10 });
    for (let i = 1; i <= 10; i++)
      await queue.enqueue([event("hot", "site", i)]);
    await expect(queue.enqueue([event("hot")])).rejects.toThrow();
    await queue.enqueue([event("small")]);
    const order: string[] = [];
    consumer(async (batch) => {
      order.push(batch.teamId);
      await Bun.sleep(40);
    });
    await eventually(async () => (await queue.status()).pending === 0);
    expect(order.filter((t) => t === "hot")).toHaveLength(10);
    expect(order.indexOf("small")).toBeLessThan(10);
  },
  15000,
);

integration(
  "site partitions remain fixed after a producer restart or changed defaults",
  async () => {
    const { queue, options, consumer } = fixture({ partitions: 3 });
    await queue.enqueue([event("team", "a"), event("team", "b")]);
    const other = new IngestQueue(url!, { ...options, partitions: 1 });
    cleanup.push(() => other.close());
    await other.enqueue([event("team", "a", 2), event("team", "b", 2)]);
    const state = await queue.teamStatus("team");
    expect(state.partitions).toHaveLength(3);
    const received: string[] = [];
    consumer(async (batch) => {
      received.push(...batch.events.map((e) => `${e.siteId}:${e.sequence}`));
    });
    await eventually(async () => (await queue.status()).pending === 0);
    for (const site of ["a", "b"])
      expect(received.filter((e) => e.startsWith(site))).toEqual([
        `${site}:1`,
        `${site}:2`,
      ]);
    expect(
      teamQueueName("team", teamPartition("a", 3), options.namespace),
    ).not.toBe(
      teamQueueName("other", teamPartition("a", 3), options.namespace),
    );
  },
);

integration(
  "legacy jobs must drain before new team queues accept events",
  async () => {
    const { queue, options, consumer } = fixture();
    const old = new OrderedIngestQueue(url!, { name: options.legacyName });
    cleanup.push(() => old.close());
    await old.enqueue([event("old")]);
    await expect(queue.enqueue([event("new")])).rejects.toThrow("Legacy");
    const seen: string[] = [];
    consumer(async (batch) => {
      seen.push(batch.teamId);
    });
    await eventually(async () => (await old.status()).pending === 0);
    await queue.enqueue([event("new")]);
    await eventually(async () => (await queue.status()).pending === 0);
    expect(seen).toEqual(["old", "new"]);
  },
);
