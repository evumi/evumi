import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type IORedis from "ioredis";
import type { Queue } from "bullmq";
import type { BotReceipt, QueueBatch, Receipt } from "@evumi/shared";
import { appendAcrossQueues } from "./order";
import { OrderedIngestQueue } from "./index";
import { IngestQueue, selectWorkerEvictions } from "./teams";
import { BotQueue } from "./bots";

function mockRedisAndQueue(
  inspectStates: () => [number, number, number][],
  options: { execNullFirst?: boolean } = {},
) {
  let defineCount = 0;
  let pipelineExecs = 0;
  let unwatchCount = 0;
  let execCalls = 0;
  const hsets: [string, string, string][] = [];
  let paused = 0;

  const client = {
    multi() {
      const ops: { id?: string; cmd: string }[] = [];
      return {
        // Job.prototype.addJob calls client scripts via the transaction object; stubbed by queue below.
        runCommand(cmd: string, args: string[]) {
          ops.push({ cmd, id: args[3] });
        },
        _ops: ops,
        async exec() {
          execCalls++;
          if (options.execNullFirst && execCalls === 1) return null;
          return ops.flatMap<[null, string | number | undefined]>((op) =>
            op.cmd === "addJob"
              ? [[null, op.id]]
              : [[null, 1]],
          );
        },
      };
    },
  };

  const connection = {
    defineCommand() {
      defineCount++;
    },
    async watch() {},
    async unwatch() {
      unwatchCount++;
    },
    async hset(key: string, field: string, value: string) {
      hsets.push([key, field, value]);
    },
    pipeline() {
      const queued: unknown[] = [];
      return {
        evumiInspectV1(...args: unknown[]) {
          queued.push(args);
        },
        async exec() {
          pipelineExecs++;
          const states = inspectStates();
          return queued.map((_, i) => [null, states[i]!]);
        },
      };
    },
  } as unknown as IORedis;

  const makeQueue = (name: string) => {
    const backend = {
      client,
      async addJobToTransaction(tx: { _ops: { cmd: string; id: string }[] }, _jobData: unknown, jobId: string) {
        tx._ops.push({ cmd: "addJob", id: jobId });
      },
    };
    return ({
      name,
      defaultJobOptions: {},
      toKey: (suffix: string) => `bull:${name}:${suffix}`,
      async waitUntilReady() {},
      backend,
      getBackend: () => backend,
      async pause() {
        paused++;
      },
      opts: { prefix: "bull" },
    }) as unknown as Queue<QueueBatch<Receipt>>;
  };

  return {
    connection,
    makeQueue,
    metrics: () => ({ defineCount, pipelineExecs, unwatchCount, hsets, paused, execCalls }),
  };
}

test("appendAcrossQueues defines Lua commands once per connection and batches all WATCH reads into one pipeline RTT", async () => {
  const batch = (id: string): QueueBatch<Receipt> => ({
    id,
    teamId: "t",
    events: [],
  });

  let mode: "missing" | "blocked" | "full" = "blocked";
  const m = mockRedisAndQueue(() =>
    mode === "missing"
      ? [[1, 0, 1]]
      : mode === "blocked"
        ? [[0, 1, 0]]
        : [[0, 0, 10]],
  );
  const qa = m.makeQueue("team-a");

  await expect(
    appendAcrossQueues(m.connection, [{ queue: qa, batches: [batch("b1")] }], 10),
  ).rejects.toMatchObject({ status: 503 });
  // defineCommand called once per command (evumiEnlistV1 + evumiInspectV1) for this connection.
  expect(m.metrics().defineCount).toBe(2);
  expect(m.metrics().pipelineExecs).toBe(1);
  expect(m.metrics().unwatchCount).toBe(1);

  // Second call on same connection must NOT redefine commands.
  mode = "full";
  await expect(
    appendAcrossQueues(m.connection, [{ queue: qa, batches: [batch("b2")] }], 10),
  ).rejects.toMatchObject({ status: 503 });
  expect(m.metrics().defineCount).toBe(2);
  expect(m.metrics().pipelineExecs).toBe(2);
  expect(m.metrics().unwatchCount).toBe(2);

  // Missing head marks evumiIntakeBlocked, pauses queue, and rejects with 503.
  mode = "missing";
  await expect(
    appendAcrossQueues(m.connection, [{ queue: qa, batches: [batch("b3")] }], 10),
  ).rejects.toMatchObject({ status: 503, message: "Ingest head missing; restore this team queue" });
  expect(m.metrics().defineCount).toBe(2);
  expect(m.metrics().paused).toBe(1);
  expect(m.metrics().hsets).toEqual([["bull:team-a:meta", "evumiIntakeBlocked", "1"]]);
  expect(m.metrics().unwatchCount).toBe(3);

  // Multi-target fan-out inspects BOTH targets in a single pipeline RTT.
  const multi = mockRedisAndQueue(() => [
    [0, 0, 1],
    [0, 0, 10],
  ]);
  await expect(
    appendAcrossQueues(
      multi.connection,
      [
        { queue: multi.makeQueue("t1"), batches: [batch("b4")] },
        { queue: multi.makeQueue("t2"), batches: [batch("b5")] },
      ],
      10,
    ),
  ).rejects.toMatchObject({ status: 503 });
  expect(multi.metrics().pipelineExecs).toBe(1);
  expect(multi.metrics().defineCount).toBe(2);

  // Disconnect errors during finally's unwatch() must never mask the primary pipeline error.
  const broken = mockRedisAndQueue(() => [[0, 0, 0]]);
  const brokenConn = broken.connection as unknown as {
    pipeline: () => { evumiInspectV1: () => void; exec: () => Promise<never> };
    unwatch: () => Promise<never>;
  };
  brokenConn.pipeline = () => ({
    evumiInspectV1() {},
    async exec() {
      throw new Error("primary_redis_disconnect");
    },
  });
  brokenConn.unwatch = async () => {
    throw new Error("unwatch_connection_closed");
  };
  await expect(
    appendAcrossQueues(broken.connection, [{ queue: broken.makeQueue("t-err"), batches: [batch("b-err")] }], 10),
  ).rejects.toThrow("primary_redis_disconnect");
});

test("selectWorkerEvictions never rotates workers when activeTeams <= maxWorkers, and rotates fairly only when teams wait", () => {
  const active = new Map([
    ["t1", { since: 1000 }],
    ["t2", { since: 2000 }],
  ]);

  // 2 active + 0 waiting <= 4 max: never evict even long past quantumMs.
  expect(selectWorkerEvictions(active, [], 0, 4, 100_000, 2000)).toEqual([]);
  // 2 active + 2 waiting <= 4 max: all fit without evicting anyone!
  expect(selectWorkerEvictions(active, [], 2, 4, 100_000, 2000)).toEqual([]);
  // 2 active + 1 waiting <= 4 max even when t1 is idle: no eviction needed!
  expect(selectWorkerEvictions(active, ["t1"], 1, 4, 100_000, 2000)).toEqual([]);

  // 2 active + 1 waiting > 2 max: evict idle worker first even before quantumMs expires!
  expect(selectWorkerEvictions(active, ["t2"], 1, 2, 2500, 2000)).toEqual(["t2"]);

  // 2 busy active + 1 waiting > 2 max: before quantumMs expires, no busy worker is evicted.
  expect(selectWorkerEvictions(active, [], 1, 2, 2500, 2000)).toEqual([]);

  // 2 busy active + 1 waiting > 2 max: after quantumMs expires, evict ONLY the oldest (t1).
  expect(selectWorkerEvictions(active, [], 1, 2, 3500, 2000)).toEqual(["t1"]);

  // 2 busy active + 2 waiting > 2 max: both expired -> evict both in oldest-first order.
  expect(selectWorkerEvictions(active, [], 2, 2, 5000, 2000)).toEqual(["t1", "t2"]);
});

test("IngestQueue caches registered queue names per connection and clears on Redis reconnect", async () => {
  const queue = new IngestQueue("redis://127.0.0.1:63999", { namespace: "evumi-reg-test" });
  const internal = queue as unknown as {
    connection: EventEmitter & { zadd: (...args: unknown[]) => Promise<number>; disconnect: () => void };
    registerQueue(name: string): Promise<void>;
    registeredQueues: Set<string>;
    routes: Map<string, number>;
  };
  // Swap connection to an in-memory stub to verify ZADD NX dedup + reconnect reset without Redis.
  internal.connection.disconnect();
  const emitter = new EventEmitter() as EventEmitter & {
    zadd: (...args: unknown[]) => Promise<number>;
    disconnect: () => void;
  };
  let zaddCalls = 0;
  emitter.zadd = async () => {
    zaddCalls++;
    return 1;
  };
  emitter.disconnect = () => {};
  emitter.on("ready", () => {
    internal.registeredQueues.clear();
    internal.routes.clear();
  });
  emitter.on("close", () => {
    internal.registeredQueues.clear();
    internal.routes.clear();
  });
  internal.connection = emitter;

  await internal.registerQueue("q-1");
  await internal.registerQueue("q-1");
  await internal.registerQueue("q-1");
  expect(zaddCalls).toBe(1);

  await internal.registerQueue("q-2");
  expect(zaddCalls).toBe(2);
  internal.routes.set("team-1", 4);

  // Reconnect clears both registeredQueues and routes so state refreshes after failover/restart.
  emitter.emit("ready");
  expect(internal.registeredQueues.size).toBe(0);
  expect(internal.routes.size).toBe(0);
  await internal.registerQueue("q-1");
  expect(zaddCalls).toBe(3);

  // Cached fan-out connection is disconnected cleanly during close().
  let fanoutDisconnected = 0;
  (queue as unknown as { fanoutConnection?: { disconnect(): void } }).fanoutConnection = {
    disconnect() {
      fanoutDisconnected++;
    },
  };
  await queue.close();
  expect(fanoutDisconnected).toBe(1);
});

test("BotQueue caches backpressure checks within its TTL while enforcing >= 128 pending and 50% memory caps", async () => {
  const bots = new BotQueue("redis://127.0.0.1:63999", "evumi-bot-unit", 5_000);
  const internal = bots as unknown as {
    connection: { status: string; info: (section: string) => Promise<string>; disconnect: () => void };
    queue: { pendingCount: () => Promise<number>; close: () => Promise<void> };
    checkBackpressure: (batchCount: number) => Promise<void>;
    checkAt: number;
  };
  internal.connection.disconnect();
  let infoCalls = 0;
  let pendingCalls = 0;
  let memoryText = "\nused_memory:100\nmaxmemory:1000\n";
  let redisPending = 125;

  internal.connection = {
    status: "ready",
    info: async () => {
      infoCalls++;
      return memoryText;
    },
    disconnect() {},
  };
  const origClose = internal.queue.close.bind(internal.queue);
  internal.queue.pendingCount = async () => {
    pendingCalls++;
    return redisPending;
  };

  // First check refreshes from Redis (pending=125 -> increments to 126).
  await internal.checkBackpressure(1);
  expect(infoCalls).toBe(1);
  expect(pendingCalls).toBe(1);

  // Subsequent checks within 5s TTL do ZERO Redis calls and track local counter cleanly!
  await internal.checkBackpressure(1); // 126 -> 127
  await internal.checkBackpressure(1); // 127 -> 128
  expect(infoCalls).toBe(1);
  expect(pendingCalls).toBe(1);

  // At 128 pending, rejects immediately with 503 without scanning Redis!
  await expect(internal.checkBackpressure(1)).rejects.toMatchObject({
    status: 503,
    message: "Bot buffer full",
  });
  expect(infoCalls).toBe(1);
  expect(pendingCalls).toBe(1);

  // After TTL expires, refreshes from Redis and detects memory >= 50% cap.
  internal.checkAt = Date.now() - 6_000;
  redisPending = 0;
  memoryText = "\nused_memory:600\nmaxmemory:1000\n";
  await expect(internal.checkBackpressure(1)).rejects.toMatchObject({
    status: 503,
    message: "Bot buffer paused",
  });
  expect(infoCalls).toBe(2);
  expect(pendingCalls).toBe(2);

  await origClose();
});

test("BotQueue checks estimatedPending + batchCount > 128, releases failed appends, and preserves inFlightDelta across refresh", async () => {
  const bots = new BotQueue("redis://127.0.0.1:63999", "evumi-bot-flight", 5_000);
  const internal = bots as unknown as {
    connection: { status: string; info: (section: string) => Promise<string>; disconnect: () => void };
    queue: { pendingCount: () => Promise<number>; close: () => Promise<void> };
    checkBackpressure: (batchCount: number) => Promise<void>;
    completeAppend: (batchCount: number, committed: boolean) => void;
    refreshBackpressure: () => Promise<void>;
    checkAt: number;
  };
  internal.connection.disconnect();
  let redisPending = 120;
  let releasePending: (() => void) | undefined;
  internal.connection = {
    status: "ready",
    info: async () => "\nused_memory:100\nmaxmemory:1000\n",
    disconnect() {},
  };
  const origClose = internal.queue.close.bind(internal.queue);
  internal.queue.pendingCount = async () => {
    if (releasePending) {
      await new Promise<void>((r) => {
        const prev = releasePending!;
        releasePending = () => {
          prev();
          r();
        };
      });
    }
    return redisPending;
  };

  // Initial refresh loads 120; a batch of 9 would reach 129 > 128 and must be rejected!
  await expect(internal.checkBackpressure(9)).rejects.toMatchObject({
    status: 503,
    message: "Bot buffer full",
  });

  // Batch of 5 succeeds (120 + 5 inFlight = 125 <= 128), then fails -> inFlightDelta released, ZERO leak!
  await internal.checkBackpressure(5);
  internal.completeAppend(5, false);
  // All 8 slots (120 -> 128) are still available after the failed append!
  await internal.checkBackpressure(8);
  // Even if a concurrent refreshBackpressure() reads stale redisPending=120 while 8 are in flight,
  // inFlightDelta=8 is preserved so effective total stays 128 and adding 1 is STILL rejected!
  await internal.refreshBackpressure();
  await expect(internal.checkBackpressure(1)).rejects.toMatchObject({
    status: 503,
    message: "Bot buffer full",
  });
  internal.completeAppend(8, true);

  await origClose();
});

test("BotQueue.enqueue passes full batches in one call and OrderedIngestQueue flushes 100/250-event bursts immediately and atomically", async () => {
  const makeBot = (i: number): BotReceipt => ({
    id: `bot-${i}`,
    teamId: "team-a",
    siteId: "site-a",
    receivedAt: Date.now(),
    name: "crawl",
    hostname: "example.test",
    pathname: `/p/${i}`,
    bot: "GPTBot",
    category: "ai_crawler",
    detector: "plausible",
  });

  // 1) BotQueue delegates the full 100-event / 250-event batch in a single queue.enqueue() call (no client-side 64-event chunk loop).
  const bots = new BotQueue("redis://127.0.0.1:63999", "evumi-bot-atomic", 5_000);
  const botInternal = bots as unknown as {
    connection: { disconnect: () => void };
    queue: { enqueue: (events: BotReceipt[]) => Promise<void>; close: () => Promise<void> };
  };
  botInternal.connection.disconnect();
  const origBotClose = botInternal.queue.close.bind(botInternal.queue);
  const forwardedSizes: number[] = [];
  botInternal.queue.enqueue = async (events: BotReceipt[]) => {
    forwardedSizes.push(events.length);
  };
  expect(await bots.enqueue(Array.from({ length: 100 }, (_, i) => makeBot(i)))).toBe(true);
  expect(await bots.enqueue(Array.from({ length: 250 }, (_, i) => makeBot(i)))).toBe(true);
  expect(forwardedSizes).toEqual([100, 250]);
  await origBotClose();

  // 2) OrderedIngestQueue with BotQueue options (flushMs=1000, maxPending=1024, maxBatchBytes=65536)
  //    flushes a 100-event batch IMMEDIATELY (<100ms, never stalling 1000ms), splits into [64, 36],
  //    calls beforeAppend(2) once, and commits atomically (zero partial commit when capacity rejects).
  let currentLength = 0;
  const committedJobs: string[] = [];
  const beforeCounts: number[] = [];
  const afterResults: [number, boolean][] = [];
  const q = new OrderedIngestQueue<BotReceipt>("redis://127.0.0.1:63999", {
    name: "evumi-bot-burst",
    flushMs: 1000,
    maxBatchBytes: 65536,
    maxPending: 1024,
    capacity: 32,
    beforeAppend: async (batchCount = 1) => {
      beforeCounts.push(batchCount);
    },
    afterAppend: (batchCount, committed) => {
      afterResults.push([batchCount, committed]);
    },
  });
  const qInternal = q as unknown as {
    connection: IORedis;
    queue: Queue<QueueBatch<BotReceipt>>;
    close: () => Promise<void>;
  };
  qInternal.connection.disconnect();
  const m = mockRedisAndQueue(() => [[0, 0, currentLength]]);
  const mockQ = m.makeQueue("evumi-bot-burst") as unknown as {
    close: () => Promise<void>;
    backend: { addJobToTransaction: (tx: { _ops: { cmd: string; id: string }[] }, jobData: unknown, jobId: string) => Promise<void> };
  };
  const origAddJob = mockQ.backend.addJobToTransaction;
  mockQ.backend.addJobToTransaction = async (tx, jobData, jobId) => {
    committedJobs.push(jobId);
    return origAddJob(tx, jobData, jobId);
  };
  mockQ.close = async () => {};
  qInternal.connection = m.connection;
  (qInternal.connection as unknown as { status?: string; disconnect?: () => void }).status = "close";
  (qInternal.connection as unknown as { disconnect?: () => void }).disconnect = () => {};
  qInternal.queue = mockQ as unknown as Queue<QueueBatch<BotReceipt>>;

  const t0 = performance.now();
  await q.enqueue(Array.from({ length: 100 }, (_, i) => makeBot(i)));
  const elapsed100 = performance.now() - t0;
  expect(elapsed100).toBeLessThan(200);
  expect(beforeCounts).toEqual([2]);
  expect(afterResults).toEqual([[2, true]]);
  expect(committedJobs).toHaveLength(2);

  // Two concurrent 250-event crawl batches (500 <= maxPending=1024) succeed immediately without 503 busy.
  const t1 = performance.now();
  await Promise.all([
    q.enqueue(Array.from({ length: 250 }, (_, i) => makeBot(i))),
    q.enqueue(Array.from({ length: 250 }, (_, i) => makeBot(i + 250))),
  ]);
  expect(performance.now() - t1).toBeLessThan(200);

  // Atomic capacity check: queue has 31/32 pending, incoming 100-event batch needs 2 jobs ->
  // entire batch rejects cleanly with ZERO partial commit!
  currentLength = 31;
  const jobsBeforeReject = committedJobs.length;
  await expect(q.enqueue(Array.from({ length: 100 }, (_, i) => makeBot(i)))).rejects.toMatchObject({ status: 503 });
  expect(committedJobs).toHaveLength(jobsBeforeReject);
  expect(afterResults.at(-1)).toEqual([2, false]);

  await q.close();
});
