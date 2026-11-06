import { createHash } from "node:crypto";
import { appendAcrossQueues } from "./order";
import { outage } from "./outage";
import type { QueueBatch, QueueEvent, Receipt } from "@evumi/shared";
import { HttpError } from "@evumi/shared";
import {
  OrderedIngestQueue,
  orderedWorker,
  redis,
  queueName,
  type Options,
} from "./index";

type TeamOptions = Options & {
  namespace?: string;
  legacyName?: string;
  partitions?: number;
  maxWorkers?: number;
  pollMs?: number;
  quantumMs?: number;
};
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
function integer(value: unknown, fallback: number, max: number) {
  const number = Number(value ?? fallback);
  if (!Number.isInteger(number) || number < 1 || number > max)
    throw new Error(`Expected integer between 1 and ${max}`);
  return number;
}

/** A durable queue/ledger per team, with a stable site partition for future team sharding. */
export class IngestQueue<T extends QueueEvent = Receipt> {
  private legacy: OrderedIngestQueue<T>;
  private connection: ReturnType<typeof redis>;
  private lanes = new Map<
    string,
    { queue: OrderedIngestQueue<T>; users: number }
  >();
  private routes = new Map<string, number>();
  private gate: Promise<unknown> = Promise.resolve();
  private migrated = false;
  private closed = false;
  private fanouts = new Set<Promise<void>>();
  private prefix: string;
  private partitions: number;
  constructor(
    private url: string,
    private options: TeamOptions = {},
  ) {
    this.prefix = options.namespace || namespace;
    this.partitions = integer(
      options.partitions ?? process.env.INGEST_TEAM_PARTITIONS,
      1,
      16,
    );
    this.legacy = new OrderedIngestQueue<T>(url, {
      ...options,
      name: options.name || options.legacyName || queueName,
    });
    this.connection = redis(url);
    this.connection.on("error", () => {});
  }
  // Explicitly named queues retain the v1 API for isolated recovery tooling/tests.
  get queue() {
    return this.legacy.queue;
  }
  private async ready() {
    if (this.connection.status === "ready") return;
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        this.connection.off("ready", onReady);
        this.connection.off("error", onError);
        error ? reject(error) : resolve();
      };
      const onReady = () => finish(),
        onError = (error: Error) => finish(error);
      const timer = setTimeout(
        () => finish(new HttpError(503, "Event routing unavailable")),
        5000,
      );
      this.connection.once("ready", onReady);
      this.connection.once("error", onError);
    });
  }
  private async route(teamId: string, siteId: string) {
    let count = this.routes.get(teamId);
    if (!count) {
      const key = `${this.prefix}:partitions`;
      await this.connection.hsetnx(key, teamId, this.partitions);
      count = Number(await this.connection.hget(key, teamId));
      integer(count, 1, 16);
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
        if (this.lanes.size >= 32) {
          const idle = [...this.lanes].find(([, item]) => !item.users);
          if (!idle) throw new HttpError(503, "Event producer is busy");
          this.lanes.delete(idle[0]);
          await idle[1].queue.close();
        }
        lane = {
          queue: new OrderedIngestQueue<T>(this.url, { ...this.options, name }),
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
        // Register BEFORE append: a crash cannot strand an accepted job without discovery.
        // NX avoids resetting a hot team's scheduling position on every request.
        await this.connection.zadd(`${this.prefix}:queues`, "NX", 0, name);
        const lane = await this.acquire(name);
        try {
          await lane.queue.enqueue(batch);
        } finally {
          lane.users--;
        }
      }),
    );
  }
  private async enqueueFanout(groups: Map<string, T[]>) {
    // A request can target sites in different teams. A full/blocked destination
    // must not leave only some destinations enqueued before an HTTP 503.
    const connection = redis(this.url);
    connection.on("error", () => {});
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
          removeOnComplete: this.options.removeCompleted ? true : { age: 3600, count: 1000 },
          removeOnFail: false,
        },
      }),
      batches: [{ id: crypto.randomUUID(), teamId: events[0]!.teamId, events }],
    }));
    try {
      for (const { queue } of targets) {
        queue.on("error", () => {});
        await this.connection.zadd(
          `${this.prefix}:queues`,
          "NX",
          0,
          queue.name,
        );
      }
      await this.options.beforeAppend?.();
      await appendAcrossQueues(
        connection,
        targets,
        this.options.capacity || 2000,
      );
    } finally {
      await Promise.all(targets.map(({ queue }) => queue.close()));
      connection.disconnect();
    }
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
  async health() {
    if (this.options.name) return this.legacy.health();
    // A blocked team is reported, but must not remove healthy teams' API from service.
    await this.ready();
    await this.connection.ping();
    return this.status();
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
    await Promise.all(
      [...this.lanes.values()].map((lane) => lane.queue.close()),
    );
    await this.legacy.close();
    this.connection.disconnect();
  }
}

/** Bound the number of live workers; rotate busy teams so a hot tenant cannot monopolize slots. */
export function ingestWorker<T extends QueueEvent = Receipt>(
  url: string,
  consume: (batch: QueueBatch<NoInfer<T>>) => Promise<unknown>,
  options: TeamOptions = {},
) {
  if (options.name) return orderedWorker<T>(url, consume, options);
  const prefix = options.namespace || namespace;
  const max = integer(
    options.maxWorkers ?? process.env.INGEST_ACTIVE_WORKERS,
    4,
    16,
  );
  const connection = redis(url, true);
  connection.on("error", () => {});
  const legacy = orderedWorker<T>(url, consume, {
    ...options,
    name: options.legacyName || queueName,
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
        .hget(`bull:${name}:meta`, "paused");
    const states = await pipeline.exec();
    if (states?.some(([error]) => error))
      throw new Error("Queue discovery failed");
    const ready: string[] = [];
    const now = Date.now();
    for (let i = 0; i < names.length && !stopping; i++) {
      const name = names[i]!;
      if (!name.startsWith(`${prefix}-`) || !/^[a-zA-Z0-9-]+$/.test(name))
        continue;
      const pending = Number(states![i * 2]![1]),
        paused = !!states![i * 2 + 1]![1];
      const existing = active.get(name);
      if (existing && (paused || (!pending && now - existing.busyAt > 5000))) {
        await existing.owner.close();
        active.delete(name);
      } else if (existing && pending) existing.busyAt = now;
      if (pending && !paused && !active.has(name)) ready.push(name);
    }
    // Inspect old/idle entries in bounded pages, including active workers on every pass.
    if (discovered.length)
      await connection.zadd(
        `${prefix}:queues`,
        ...discovered.flatMap((name) => [now, name]),
      );
    if (ready.length && active.size >= max) {
      const expired = [...active].filter(
        ([, item]) => now - item.since >= (options.quantumMs || 2000),
      );
      for (const [name, item] of expired.slice(0, ready.length)) {
        await item.owner.close();
        active.delete(name);
      }
    }
    for (const name of ready) {
      if (stopping || active.size >= max) break;
      const owner = orderedWorker<T>(
        url,
        (batch) => {
          if (!name.startsWith(`${prefix}-${digest(batch.teamId)}-`))
            throw new Error("Ingestion team route mismatch");
          return consume(batch);
        },
        { ...options, name },
      );
      active.set(name, { owner, since: now, busyAt: now });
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
  };
}
