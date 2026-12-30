import { createHash } from "node:crypto";
import { appendAcrossQueues, orderKeys } from "./order";
import { outage } from "./outage";
import type { QueueBatch, QueueEvent, Receipt } from "@evumi/shared";
import { HttpError } from "@evumi/shared";
import {
  connected,
  OrderedIngestQueue,
  orderedWorker,
  redis,
  queueName,
  type Options,
  type WorkerOptions,
} from "./index";

type TeamOptions = Options & {
  namespace?: string;
  legacyName?: string;
  partitions?: number;
  maxWorkers?: number;
  maxLanes?: number;
  pollMs?: number;
  quantumMs?: number;
  idleTtlMs?: number;
};
type TeamWorkerOptions<T extends QueueEvent = Receipt> = TeamOptions &
  Pick<WorkerOptions<T>, "consumeMany">;
const namespace = "evumi-ingest-v2";
const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export const teamQueueName = (
  teamId: string,
  partition = 0,
  prefix = namespace,
) => `${prefix}-${digest(teamId)}-${partition}`;
export const teamPartition = (siteId: string, count: number) =>
  parseInt(digest(siteId).slice(0, 8), 16) % count;
function integer(value: unknown, fallback: number, max: number, min = 1) {
  const raw = value === "" ? undefined : value;
  const number = Number(raw ?? fallback);
  if (!Number.isInteger(number) || number < min || number > max)
    throw new Error(`Expected integer between ${min} and ${max}`);
  return number;
}

/** A durable queue/ledger per team, with a stable site partition for future team sharding. */
export class IngestQueue<T extends QueueEvent = Receipt> {
  private legacy: OrderedIngestQueue<T>;
  private connection: ReturnType<typeof redis>;
  private fanoutConnection?: ReturnType<typeof redis>;
  private lanes = new Map<
    string,
    { queue: OrderedIngestQueue<T>; users: number }
  >();
  private routes = new Map<string, number>();
  private registeredQueues = new Set<string>();
  private gate: Promise<unknown> = Promise.resolve();
  private fanoutGate: Promise<unknown> = Promise.resolve();
  private migrated = false;
  private closed = false;
  private fanouts = new Set<Promise<void>>();
  private prefix: string;
  private partitions: number;
  private maxLanes: number;
  private laneOptions: Options;
  constructor(
    private url: string,
    private options: TeamOptions = {},
  ) {
    this.prefix = options.namespace || namespace;
    this.partitions = integer(
      options.partitions ?? process.env.INGEST_TEAM_PARTITIONS,
      1,
      64,
    );
    this.maxLanes = integer(
      options.maxLanes ?? process.env.INGEST_MAX_LANES,
      32,
      512,
      4,
    );
    const isCustomNamespace = Boolean(options.namespace && options.namespace !== namespace);
    const defaultRemoveCompleted =
      options.removeCompleted ??
      (!isCustomNamespace && !options.name
        ? process.env.INGEST_REMOVE_COMPLETED !== "false"
        : false);
    // Human team queues default to 128 events/batch (< default INGEST_MAX_RECEIVING=256 so bursts
    // still flush immediately) and scale up via env; completed jobs are pruned to prevent Redis OOM.
    this.laneOptions = {
      ...options,
      removeCompleted: defaultRemoveCompleted,
      flushMs: options.flushMs ?? (isCustomNamespace ? 100 : integer(process.env.INGEST_FLUSH_MS, 100, 5000)),
      maxBatchEvents:
        options.maxBatchEvents ??
        (isCustomNamespace || options.name ? 64 : integer(process.env.INGEST_BATCH_MAX_EVENTS, 128, 4096)),
      maxBatchBytes:
        options.maxBatchBytes ??
        (isCustomNamespace || options.name ? 64000 : integer(process.env.INGEST_BATCH_MAX_BYTES, 262144, 8 * 1024 * 1024, 4096)),
      maxPending:
        options.maxPending ??
        (isCustomNamespace || options.name ? 256 : integer(process.env.INGEST_MAX_PENDING, 2048, 65536, 64)),
      capacity:
        options.capacity ??
        (isCustomNamespace ? 2000 : integer(process.env.INGEST_QUEUE_CAPACITY, 2000, 100000)),
    };
    this.legacy = new OrderedIngestQueue<T>(url, {
      ...this.laneOptions,
      name: options.name || options.legacyName || queueName,
    });
    this.connection = redis(url);
    this.connection.on("error", () => {});
    this.connection.on("ready", () => {
      this.registeredQueues.clear();
      this.routes.clear();
    });
    this.connection.on("close", () => {
      this.registeredQueues.clear();
      this.routes.clear();
    });
  }
  private async registerQueue(name: string) {
    if (this.registeredQueues.has(name)) return;
    // Register BEFORE append: a crash cannot strand an accepted job without discovery.
    // NX avoids resetting a hot team's scheduling position on every request.
    await this.connection.zadd(`${this.prefix}:queues`, "NX", 0, name);
    if (this.registeredQueues.size >= 1024)
      this.registeredQueues.delete(this.registeredQueues.values().next().value!);
    this.registeredQueues.add(name);
  }
  // Explicitly named queues retain the v1 API for isolated recovery tooling/tests.
  get queue() {
    return this.legacy.queue;
  }
  private ready(waitMs?: number) {
    return connected(this.connection, waitMs);
  }
  private async route(teamId: string, siteId: string) {
    let count = this.routes.get(teamId);
    if (!count) {
      const key = `${this.prefix}:partitions`;
      await this.connection.hsetnx(key, teamId, this.partitions);
      count = Number(await this.connection.hget(key, teamId));
      integer(count, 1, 64);
      if (this.routes.size >= 256)
        this.routes.delete(this.routes.keys().next().value!);
      this.routes.set(teamId, count);
    }
    return teamQueueName(teamId, teamPartition(siteId, count), this.prefix);
  }
  private async acquire(name: string) {
    const result = this.gate.then(async () => {
      if (this.closed) throw new HttpError(503, "Event queue is closed");
      let lane = this.lanes.get(name);
      if (!lane) {
        if (this.lanes.size >= this.maxLanes) {
          const idle = [...this.lanes].find(([, item]) => !item.users);
          if (!idle) throw new HttpError(503, "Event producer is busy");
          this.lanes.delete(idle[0]);
          await idle[1].queue.close();
        }
        lane = {
          queue: new OrderedIngestQueue<T>(this.url, { ...this.laneOptions, name }),
          users: 0,
        };
        this.lanes.set(name, lane);
      }
      lane.users++;
      return lane;
    });
    this.gate = result.catch(() => {});
    return result;
  }
  async enqueue(events: T[]) {
    if (this.closed) throw new HttpError(503, "Event queue is closed");
    if (!events.length) return;
    if (this.options.name) return this.legacy.enqueue(events);
    await this.ready();
    if (!this.migrated) {
      const old = await this.legacy.status();
      if (
        old.pending ||
        old.wait ||
        old.active ||
        old.delayed ||
        old.failed ||
        old.paused
      )
        throw new HttpError(
          503,
          "Legacy ingestion must drain before team queues start",
        );
      this.migrated = true;
    }
    const groups = new Map<string, T[]>();
    for (const event of events) {
      const name = await this.route(event.teamId, event.siteId);
      const group = groups.get(name) || [];
      group.push(event);
      groups.set(name, group);
    }
    if (groups.size > 1) {
      if (this.fanouts.size >= 8)
        throw new HttpError(503, "Fan-out intake is busy");
      const operation = this.enqueueFanout(groups);
      this.fanouts.add(operation);
      try {
        await operation;
      } finally {
        this.fanouts.delete(operation);
      }
      return;
    }
    await Promise.all(
      [...groups].map(async ([name, batch]) => {
        await this.registerQueue(name);
        const lane = await this.acquire(name);
        try {
          await lane.queue.enqueue(batch);
        } finally {
          lane.users--;
        }
      }),
    );
  }
  private enqueueFanout(groups: Map<string, T[]>) {
    // A request can target sites in different teams. A full/blocked destination
    // must not leave only some destinations enqueued before an HTTP 503.
    // Serialize WATCH/MULTI transactions on a single reusable fan-out connection.
    const operation = this.fanoutGate.then(async () => {
      if (this.closed) throw new HttpError(503, "Event queue is closed");
      if (!this.fanoutConnection || this.fanoutConnection.status === "end") {
        this.fanoutConnection = redis(this.url);
        this.fanoutConnection.on("error", () => {});
      }
      const connection = this.fanoutConnection;
      await connected(connection);
      // Use BullMQ queues on one connection so WATCH and MULTI share their transaction.
      const { Queue } = await import("bullmq");
      const targets = [...groups].map(([name, events]) => ({
        queue: new Queue<QueueBatch<T>>(name, {
          connection,
          defaultJobOptions: {
            attempts: this.options.attempts || 8,
            backoff: {
              type: "exponential",
              delay: this.options.retryDelay || 1000,
            },
            removeOnComplete: this.laneOptions.removeCompleted ? true : { age: 3600, count: 1000 },
            removeOnFail: false,
          },
        }),
        batches: [{ id: crypto.randomUUID(), teamId: events[0]!.teamId, events }],
      }));
      try {
        for (const { queue } of targets) {
          queue.on("error", () => {});
          await this.registerQueue(queue.name);
        }
        await this.options.beforeAppend?.(targets.length);
        let appended = false;
        try {
          await appendAcrossQueues(
            connection,
            targets,
            this.laneOptions.capacity || 2000,
          );
          appended = true;
        } finally {
          this.options.afterAppend?.(targets.length, appended);
        }
      } finally {
        await Promise.all(targets.map(({ queue }) => queue.close()));
      }
    });
    this.fanoutGate = operation.catch(() => {});
    return operation;
  }
  async teamStatus(teamId: string) {
    await this.ready();
    const count = Number(
      await this.connection.hget(`${this.prefix}:partitions`, teamId),
    );
    const partitions = [];
    for (let i = 0; i < count; i++) {
      const lane = await this.acquire(teamQueueName(teamId, i, this.prefix));
      try {
        partitions.push({ partition: i, ...(await lane.queue.status()) });
      } finally {
        lane.users--;
      }
    }
    return { teamId, partitions, legacy: await this.legacy.status() };
  }
  /** Lightweight pending batch count (LLEN only; skips full job-state inspection). */
  async pendingCount() {
    await this.ready();
    if (this.options.name) {
      await this.legacy.queue.waitUntilReady();
      return this.connection.llen(orderKeys(this.legacy.queue).pending);
    }
    let total = await this.connection.llen(orderKeys(this.legacy.queue).pending);
    let cursor = "0";
    do {
      const page = await this.connection.zscan(
        `${this.prefix}:queues`,
        cursor,
        "COUNT",
        64,
      );
      cursor = page[0];
      const names = page[1].filter((_, i) => i % 2 === 0);
      if (!names.length) continue;
      const pipeline = this.connection.pipeline();
      for (const name of names) pipeline.llen(`bull:${name}:ingest-order`);
      const data = await pipeline.exec();
      if (data?.some(([error]) => error))
        throw new Error("Unable to inspect ingestion queue depth");
      for (const [, value] of data!) total += Number(value || 0);
    } while (cursor !== "0");
    return total;
  }
  async status() {
    await this.ready();
    const legacy = await this.legacy.status();
    if (this.options.name)
      return {
        ...legacy,
        queues: 1,
        blockedQueues: legacy.paused || legacy.failed ? 1 : 0,
      };
    const totals = {
      ...legacy,
      queues: 0,
      blockedQueues: legacy.paused || legacy.failed ? 1 : 0,
    };
    let cursor = "0";
    do {
      const page = await this.connection.zscan(
        `${this.prefix}:queues`,
        cursor,
        "COUNT",
        64,
      );
      cursor = page[0];
      const names = page[1].filter((_, i) => i % 2 === 0);
      const pipeline = this.connection.pipeline();
      for (const name of names) {
        const key = `bull:${name}`;
        pipeline
          .llen(`${key}:ingest-order`)
          .llen(`${key}:wait`)
          .llen(`${key}:active`)
          .zcard(`${key}:delayed`)
          .zcard(`${key}:failed`)
          .hget(`${key}:meta`, "paused");
      }
      const data = await pipeline.exec();
      if (data?.some(([error]) => error))
        throw new Error("Unable to inspect ingestion queues");
      for (let i = 0; i < names.length; i++) {
        const values = data!
          .slice(i * 6, i * 6 + 6)
          .map(([, value]) => Number(value || 0));
        totals.queues++;
        totals.pending += values[0]!;
        totals.wait += values[1]!;
        totals.active += values[2]!;
        totals.delayed += values[3]!;
        totals.failed += values[4]!;
        if (values[4] || values[5]) totals.blockedQueues++;
      }
    } while (cursor !== "0");
    totals.paused = totals.blockedQueues > 0;
    return totals;
  }
  /**
   * Readiness: is Redis usable for intake. No counts: status() scans every team queue and its
   * result never decided readiness, because a blocked team must not remove healthy teams' API
   * from service. An explicitly named single queue keeps its recovery verdict.
   */
  async health(connectMs?: number) {
    if (this.options.name) return this.legacy.health(connectMs);
    await this.ready(connectMs);
    await this.connection.ping();
  }
  async retryFailed(teamId?: string) {
    if (this.options.name || !teamId) return this.legacy.retryFailed();
    await this.ready();
    const count = Number(
      await this.connection.hget(`${this.prefix}:partitions`, teamId),
    );
    if (!count) return { retried: 0 };
    let retried = 0;
    for (let i = 0; i < count; i++) {
      const lane = await this.acquire(teamQueueName(teamId, i, this.prefix));
      try {
        retried += (await lane.queue.retryFailed()).retried;
      } finally {
        lane.users--;
      }
    }
    return { retried };
  }
  async close() {
    this.closed = true;
    await this.gate;
    await Promise.allSettled([...this.fanouts]);
    await this.fanoutGate;
    await Promise.all(
      [...this.lanes.values()].map((lane) => lane.queue.close()),
    );
    await this.legacy.close();
    this.fanoutConnection?.disconnect();
    this.fanoutConnection = undefined;
    this.connection.disconnect();
  }
  /** Drops every connection without waiting for Redis; pending sends fail. */
  abort() {
    this.closed = true;
    for (const lane of this.lanes.values()) lane.queue.abort();
    this.legacy.abort();
    this.fanoutConnection?.disconnect();
    this.connection.disconnect();
  }
}

export function selectWorkerEvictions(
  active: ReadonlyMap<string, { since: number }>,
  idleActive: readonly string[],
  readyCount: number,
  maxWorkers: number,
  now: number,
  quantumMs: number,
): string[] {
  const needed = active.size + readyCount - maxWorkers;
  if (readyCount <= 0 || needed <= 0) return [];
  let toClose = Math.min(readyCount, needed);
  const evict: string[] = [];
  for (const name of idleActive) {
    if (toClose <= 0) break;
    if (!active.has(name)) continue;
    evict.push(name);
    toClose--;
  }
  if (toClose > 0) {
    const evicted = new Set(evict);
    const expired = [...active]
      .filter(
        ([name, item]) => !evicted.has(name) && now - item.since >= quantumMs,
      )
      .sort((a, b) => a[1].since - b[1].since);
    for (const [name] of expired.slice(0, toClose)) evict.push(name);
  }
  return evict;
}

/** Bound the number of live workers; rotate busy teams so a hot tenant cannot monopolize slots. */
export function ingestWorker<T extends QueueEvent = Receipt>(
  url: string,
  consume: (batch: QueueBatch<NoInfer<T>>) => Promise<unknown>,
  options: TeamWorkerOptions<T> = {},
) {
  const isCustomNamespace = Boolean(options.namespace && options.namespace !== namespace);
  const workerOpts: TeamWorkerOptions<T> = {
    ...options,
    coalesceMaxEvents:
      options.coalesceMaxEvents ??
      (isCustomNamespace ? 64 : integer(process.env.INGEST_COALESCE_MAX_EVENTS, 16384, 65536, 64)),
    coalesceMaxBatches:
      options.coalesceMaxBatches ??
      (isCustomNamespace ? 1 : integer(process.env.INGEST_COALESCE_MAX_BATCHES, 64, 256, 1)),
    coalesceMaxBytes:
      options.coalesceMaxBytes ??
      (isCustomNamespace ? 65536 : integer(process.env.INGEST_COALESCE_MAX_BYTES, 16 * 1024 * 1024, 64 * 1024 * 1024, 65536)),
  };
  if (workerOpts.name) return orderedWorker<T>(url, consume, workerOpts);
  const prefix = workerOpts.namespace || namespace;
  const max = integer(
    workerOpts.maxWorkers ?? process.env.INGEST_ACTIVE_WORKERS,
    4,
    64,
  );
  const connection = redis(url, true);
  connection.on("error", () => {});
  const legacy = orderedWorker<T>(url, consume, {
    ...workerOpts,
    name: workerOpts.legacyName || queueName,
  });
  const active = new Map<
    string,
    { owner: ReturnType<typeof orderedWorker<T>>; since: number; busyAt: number }
  >();
  let stopping = false,
    timer: ReturnType<typeof setTimeout> | undefined;
  let tick: Promise<void> = Promise.resolve();
  async function schedule() {
    const discovered = await connection.zrange(`${prefix}:queues`, 0, 31);
    const names = [...new Set([...discovered, ...active.keys()])];
    const pipeline = connection.pipeline();
    for (const name of names)
      pipeline
        .llen(`bull:${name}:ingest-order`)
        .hget(`bull:${name}:meta`, "paused")
        .llen(`bull:${name}:wait`)
        .zcard(`bull:${name}:delayed`)
        .llen(`bull:${name}:active`);
    const states = await pipeline.exec();
    if (states?.some(([error]) => error))
      throw new Error("Queue discovery failed");
    const ready: string[] = [];
    const idleActive: string[] = [];
    const idleTtlMs = options.idleTtlMs ?? 60_000;
    const now = Date.now();
    for (let i = 0; i < names.length && !stopping; i++) {
      const name = names[i]!;
      if (!name.startsWith(`${prefix}-`) || !/^[a-zA-Z0-9-]+$/.test(name))
        continue;
      const base = i * 5;
      const pending = Number(states![base]![1]),
        paused = !!states![base + 1]![1],
        wait = Number(states![base + 2]![1]),
        delayed = Number(states![base + 3]![1]),
        activeCount = Number(states![base + 4]![1]);
      // Keep a team active/schedulable while coalesced BullMQ jobs still sit in wait/delayed/active
      // so they are always popped and completed rather than stranded after commitHeads.
      const hasWork = pending > 0 || wait > 0 || delayed > 0 || activeCount > 0;
      const existing = active.get(name);
      if (existing) {
        if (paused || (!hasWork && now - existing.busyAt > idleTtlMs)) {
          await existing.owner.close();
          active.delete(name);
        } else if (hasWork) {
          existing.busyAt = now;
        } else {
          idleActive.push(name);
        }
      }
      if (hasWork && !paused && !active.has(name)) ready.push(name);
    }
    // Inspect old/idle entries in bounded pages, including active workers on every pass.
    if (discovered.length)
      await connection.zadd(
        `${prefix}:queues`,
        ...discovered.flatMap((name) => [now, name]),
      );
    // Sort idle active workers longest-idle first so eviction prefers the stalest worker.
    idleActive.sort(
      (a, b) => (active.get(a)?.busyAt ?? 0) - (active.get(b)?.busyAt ?? 0),
    );
    // Only rotate active workers when waiting teams exceed available worker slots.
    const evictNow = Date.now();
    for (const name of selectWorkerEvictions(
      active,
      idleActive,
      ready.length,
      max,
      evictNow,
      options.quantumMs || 2000,
    )) {
      const item = active.get(name);
      if (!item) continue;
      await item.owner.close();
      active.delete(name);
    }
    const startedAt = Date.now();
    for (const name of ready) {
      if (stopping || active.size >= max) break;
      const owner = orderedWorker<T>(
        url,
        (batch) => {
          if (!name.startsWith(`${prefix}-${digest(batch.teamId)}-`))
            throw new Error("Ingestion team route mismatch");
          return consume(batch);
        },
        {
          ...workerOpts,
          name,
          ...(workerOpts.consumeMany
            ? {
                consumeMany: (batches) => {
                  for (const batch of batches) {
                    if (!name.startsWith(`${prefix}-${digest(batch.teamId)}-`))
                      throw new Error("Ingestion team route mismatch");
                  }
                  return workerOpts.consumeMany!(batches);
                },
              }
            : {}),
        },
      );
      active.set(name, { owner, since: startedAt, busyAt: startedAt });
    }
  }
  // While Redis is down every pass fails: back off and log the outage once, not every 100 ms.
  const scheduling = outage("Team queue scheduling", options.pollMs || 100);
  function poll() {
    let delay = options.pollMs || 100;
    tick = schedule()
      .then(() => {
        delay = scheduling.ok();
      })
      .catch((error) => {
        delay = scheduling.fail(error);
      })
      .finally(() => {
        if (!stopping) timer = setTimeout(poll, delay);
      });
  }
  poll();
  return {
    worker: legacy.worker,
    connection,
    close: async () => {
      stopping = true;
      clearTimeout(timer);
      await tick;
      await Promise.all([...active.values()].map((item) => item.owner.close()));
      await legacy.close();
      connection.disconnect();
    },
    abort: () => {
      stopping = true;
      clearTimeout(timer);
      for (const item of active.values()) item.owner.abort();
      legacy.abort();
      connection.disconnect();
    },
  };
}
