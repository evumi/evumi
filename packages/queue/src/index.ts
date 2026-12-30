import { DelayedError, Queue, UnrecoverableError, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { HttpError, type Receipt, type QueueEvent, type QueueBatch } from '@evumi/shared';
import { appendOrdered, commitHead, commitHeads, orderKeys, peekCoalesce, turn } from './order';
import { outage } from './outage';
export { ImportQueue, importWorker, type ImportJob, type ImportSpoolHooks } from './imports';
export const queueName = 'mizu-ingest-v1';
export type Options = {
  flushMs?: number;
  maxBatchEvents?: number;
  maxBatchBytes?: number;
  maxPending?: number;
  coalesceMaxEvents?: number;
  coalesceMaxBatches?: number;
  coalesceMaxBytes?: number;
  removeCompleted?: boolean;
  beforeAppend?: (batchCount?: number) => Promise<void>;
  afterAppend?: (batchCount: number, committed: boolean) => void;
  name?: string;
  attempts?: number;
  retryDelay?: number;
  capacity?: number;
  lockDuration?: number;
  stalledInterval?: number;
  maxStalledCount?: number;
};
export type WorkerOptions<T extends QueueEvent = Receipt> = Options & {
  consumeMany?: (batches: QueueBatch<NoInfer<T>>[]) => Promise<unknown>;
};

function estimateStringJsonBytes(value: string): number {
  const len = value.length;
  if (len === 0) return 2;
  let bytes = 2;
  for (let i = 0; i < len; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20) {
      bytes += 6; // \u00XX
    } else if (c === 0x22 || c === 0x5c) {
      bytes += 2; // \" or \\
    } else if (c < 0x80) {
      bytes += 1;
    } else if (c < 0x800) {
      bytes += 2;
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      bytes += 4;
      i++;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Zero-allocation conservative JSON byte-length estimator (eliminates per-event JSON.stringify before BullMQ). */
export function estimateEventBytes(value: unknown, depth = 0): number {
  if (value === null || value === undefined) return 4;
  switch (typeof value) {
    case 'string':
      return estimateStringJsonBytes(value);
    case 'number':
      return 16;
    case 'boolean':
      return 5;
    case 'object': {
      if (depth > 4) return 256;
      if (Array.isArray(value)) {
        let total = 2;
        for (let i = 0; i < value.length; i++) total += estimateEventBytes(value[i], depth + 1) + 1;
        return total;
      }
      let total = 2;
      const obj = value as Record<string, unknown>;
      for (const k in obj) {
        if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
        const v = obj[k];
        if (v !== undefined) total += estimateStringJsonBytes(k) + 2 + estimateEventBytes(v, depth + 1);
      }
      return total;
    }
    default:
      return 16;
  }
}

const isOutOfMemoryError = (error: unknown): boolean =>
  error instanceof Error && /Out of Memory Error:/i.test(error.message);

function isTransientStorageError(error: unknown): boolean {
  return (
    (error instanceof HttpError && error.status === 503) ||
    (error instanceof Error && /^(IO|HTTP|Connection|Out of Memory) Error:/i.test(error.message))
  );
}
export function redis(url: string, worker = false) {
  return new IORedis(url, { maxRetriesPerRequest: worker ? null : 1, enableOfflineQueue: worker, connectTimeout: 5000 });
}
/**
 * Stops a worker from taking more jobs without waiting for Redis. BullMQ's close() waits for its
 * blocking connection to end, which never happens while that connection is reconnecting, so a
 * shutdown that lost Redis must be able to walk away. An interrupted job keeps its Redis lock and
 * is redelivered later; ingestion deduplicates it by batch ID.
 */
export function abortWorker(worker: Worker<any> | undefined) {
  // Already closing: its blocking connection was told to disconnect by that first call.
  void worker?.close(true).catch(() => {});
}
/** Consumption stopped and waits for an operator; intake may still be buffering. */
export class RecoveryRequired extends HttpError { constructor() { super(503, 'Ingestion requires recovery'); } }
/** No Redis connection became ready in time. */
export class RedisUnavailable extends HttpError { constructor() { super(503, 'Event routing unavailable'); } }
/** Waits for a connection that is still being established; commands fail at once without one. */
export async function connected(connection: IORedis, waitMs = 5000) {
  if (connection.status === 'ready') return;
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer); connection.off('ready', onReady); connection.off('error', onError);
      error ? reject(error) : resolve();
    };
    const onReady = () => finish(), onError = (error: Error) => finish(error);
    const timer = setTimeout(() => finish(new RedisUnavailable()), waitMs);
    connection.once('ready', onReady); connection.once('error', onError);
  });
}
export type QueueFault = 'redis_unreachable' | 'queue_requires_recovery' | 'unknown';
/** Why health() failed, as a category that is safe to log: never the error's message. */
export function queueFault(error: unknown): QueueFault {
  if (error instanceof RecoveryRequired) return 'queue_requires_recovery';
  if (error instanceof RedisUnavailable) return 'redis_unreachable';
  const { name, code, message } = (error ?? {}) as { name?: unknown; code?: unknown; message?: unknown };
  // Redis answered, so it is reachable; what it refused is not a connection fault.
  if (name === 'ReplyError') return 'unknown';
  return name === 'MaxRetriesPerRequestError' || typeof code === 'string' && /^E[A-Z]+$/.test(code) ||
    typeof message === 'string' && /^(Stream isn't writeable|Connection is closed)/.test(message) ? 'redis_unreachable' : 'unknown';
}
// Same verdict as status(): failed count, the paused flag, and whether the head still has its batch.
const verdict = `
local head = redis.call('LINDEX', KEYS[1], 0)
local present = 1
if head then
  present = 0
  local data = redis.call('HGET', ARGV[1] .. head, 'data')
  if data then
    local ok, batch = pcall(cjson.decode, data)
    if ok and type(batch) == 'table' and batch.id and batch.id ~= cjson.null and batch.id ~= '' and batch.id ~= 0 then present = 1 end
  end
end
return { redis.call('ZCARD', KEYS[2]), redis.call('HEXISTS', KEYS[3], 'paused'), present }`;
export function orderedWorker<T extends QueueEvent = Receipt>(url: string, consume: (batch: QueueBatch<NoInfer<T>>) => Promise<unknown>, options: WorkerOptions<T> = {}) {
  const connection = redis(url, true);
  connection.on('error', () => {});
  const queue = new Queue<QueueBatch<T>>(options.name || queueName, { connection });
  queue.on('error', () => {});
  // Tracks successor IDs already durably committed via multi-batch coalescing so BullMQ's
  // follow-up job handoffs return { duplicate: true } without an extra Redis RTT.
  const recentlyCommitted = new Set<string>();
  const coalesceMaxEvents = options.coalesceMaxEvents ?? 16384;
  const coalesceMaxBatches = options.coalesceMaxBatches ?? 64;
  const coalesceMaxBytes = options.coalesceMaxBytes ?? 16 * 1024 * 1024;
  const worker = new Worker<QueueBatch<T>>(options.name || queueName, async (job, token) => {
    if (job.id && recentlyCommitted.delete(job.id)) {
      return { duplicate: true };
    }
    if (!job.data?.id || !job.data.teamId || !Array.isArray(job.data.events)) {
      await connection.hset(queue.toKey('meta'), 'evumiIntakeBlocked', '1');
      await queue.pause();
      throw new UnrecoverableError('Ingest job data missing; restore this team queue');
    }
    const position = await turn(queue, connection, job.id!);
    if (position === 'committed') return { duplicate: true };
    if (position === 'untracked') {
      await connection.hset(queue.toKey('meta'), 'evumiIntakeBlocked', '1');
      await queue.pause();
      throw new UnrecoverableError('Ingest job has no durable order entry; recovery required');
    }
    if (position === 'wait') {
      // A delayed or stalled predecessor still owns the head. Deferral is not an ingest attempt.
      await job.moveToDelayed(Date.now() + (options.retryDelay || 1000), token);
      throw new DelayedError();
    }
    // Consumer-side batch coalescing: when consumeMany is provided, coalesce consecutive
    // FIFO successors for the same team into a single DuckDB transaction + atomic commitHeads.
    const batches: QueueBatch<T>[] = [job.data];
    if (options.consumeMany && coalesceMaxBatches > 1 && job.data.events.length < coalesceMaxEvents) {
      const headBytes = estimateEventBytes(job.data);
      const remainingBytes = coalesceMaxBytes - headBytes;
      const extra = remainingBytes > 0
        ? await peekCoalesce(queue, connection, job.id!, coalesceMaxBatches - 1, remainingBytes)
        : [];
      let totalEvents = job.data.events.length;
      for (const item of extra) {
        let parsed: QueueBatch<T>;
        try { parsed = JSON.parse(item.rawData) as QueueBatch<T>; }
        catch { break; }
        if (
          !parsed?.id ||
          parsed.id !== item.id ||
          parsed.teamId !== job.data.teamId ||
          !Array.isArray(parsed.events)
        ) break;
        if (totalEvents + parsed.events.length > coalesceMaxEvents) break;
        batches.push(parsed);
        totalEvents += parsed.events.length;
      }
    }
    let result: unknown;
    let committedIds: string[] = [job.id!];
    try {
      if (batches.length > 1 && options.consumeMany) {
        try {
          result = await options.consumeMany(batches);
          committedIds = batches.map(b => b.id);
        } catch (error) {
          if (isTransientStorageError(error) && !isOutOfMemoryError(error)) throw error;
          // Non-transient error or coalesced OOM: fall back to the head batch alone so a
          // poison successor or oversized coalesced group never blocks healthy predecessors.
          result = await consume(job.data);
          committedIds = [job.id!];
        }
      } else {
        result = await consume(job.data);
      }
    } catch (error) {
      // Storage outages must not exhaust the poison-batch retry budget. Keep the
      // durable head and back off; intake continues while Redis has capacity.
      if (isTransientStorageError(error)) {
        const delay = Math.min(30000, (options.retryDelay || 1000) * 2 ** Math.min(job.attemptsStarted - 1, 5));
        await job.moveToDelayed(Date.now() + delay, token);
        throw new DelayedError();
      }
      throw error;
    }
    await commitHeads(queue, connection, committedIds);
    if (committedIds.length > 1) {
      for (let i = 1; i < committedIds.length; i++) {
        if (recentlyCommitted.size >= 4096) recentlyCommitted.delete(recentlyCommitted.values().next().value!);
        recentlyCommitted.add(committedIds[i]!);
      }
    }
    return result;
  }, { connection, concurrency: 1,
    // Multi-node only: a worker that lost its node mid-batch stalls once, and failing after a single
    // stall would pause the team queue on every failover. Single-node mode keeps BullMQ's default.
    ...(options.maxStalledCount ? { maxStalledCount: options.maxStalledCount } : multiNode() ? { maxStalledCount: 3 } : {}),
    ...(options.lockDuration ? { lockDuration: options.lockDuration } : {}),
    ...(options.stalledInterval ? { stalledInterval: options.stalledInterval } : {}),
  });
  // Every reconnect attempt is an error event: log the outage, not each attempt.
  const down = outage('Ingestion worker connection', 0);
  worker.on('error', error => down.fail(error));
  connection.on('ready', () => down.ok());
  worker.on('failed', job => {
    console.error('Ingestion batch failed', job?.id);
    // A poison head stops consumption, not durable intake. Retry explicitly after repair.
    void job?.getState().then(state => state === 'failed' ? queue.pause() : undefined)
      .catch(() => console.error('Unable to pause failed ingestion queue'));
  });
  const recovering = (multiNode() ? recoverStalled(queue, connection) : Promise.resolve(0)).catch(() => console.error('Unable to recover stalled ingestion batches'));
  return { worker, connection,
    close: async () => { await recovering; await worker.close(); await queue.close(); await connection.quit(); },
    abort: () => { abortWorker(worker); connection.disconnect(); } };
}
const multiNode = () => process.env.EVUMI_OWNERSHIP === 'redis';
const stalledReason = /stalled more than allowable limit/i;
/**
 * A new writer retries batches that failed only because earlier writers died under them, and
 * resumes the queue when nothing else failed. Poison batches and blocked intake still wait for
 * an operator, as before.
 */
export async function recoverStalled(queue: Queue, connection: IORedis) {
  let retried = 0;
  // Retried jobs leave the failed set, so only the ones kept advance the page offset.
  for (let kept = 0; ;) {
    const failed = await queue.getFailed(kept, kept + 49);
    if (!failed.length) break;
    for (const job of failed) {
      if (!stalledReason.test(job.failedReason || '') || await turn(queue, connection, job.id!) === 'untracked') { kept++; continue; }
      await job.retry('failed', { resetAttemptsMade: true, resetAttemptsStarted: true });
      retried++;
    }
  }
  if (!retried) return 0;
  const counts = await queue.getJobCounts('failed');
  const blocked = await connection.hget(queue.toKey('meta'), 'evumiIntakeBlocked');
  if (!counts.failed && !blocked && await queue.isPaused()) await queue.resume();
  console.log(`Recovered ${retried} stalled ingestion batch(es)`);
  return retried;
}
type Pending<T extends QueueEvent> = { events: T[]; resolve: () => void; reject: (error: unknown) => void };
export class OrderedIngestQueue<T extends QueueEvent = Receipt> {
  readonly queue: Queue<QueueBatch<T>>;
  private connection: IORedis;
  private pending: Pending<T>[] = [];
  private count = 0;
  private queuedCount = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private flushing: Promise<void> | null = null;
  private closed = false;
  constructor(url: string, private options: Options = {}) {
    this.connection = redis(url); this.connection.on('error', () => {});
    this.queue = new Queue(options.name || queueName, { connection: this.connection, defaultJobOptions: { attempts: options.attempts || 8, backoff: { type: 'exponential', delay: options.retryDelay || 1000 }, removeOnComplete: options.removeCompleted ? true : { age: 3600, count: 1000 }, removeOnFail: false } });
    this.queue.on('error', () => {});
  }
  enqueue(events: T[]): Promise<void> {
    if (!events.length) return Promise.resolve();
    const maxPending = this.options.maxPending || 256;
    const maxBatchEvents = this.options.maxBatchEvents || 64;
    const flushThreshold = Math.min(maxBatchEvents, maxPending);
    if (this.closed || this.count + events.length > maxPending) return Promise.reject(new HttpError(503, 'Event queue is busy'));
    this.count += events.length;
    this.queuedCount += events.length;
    const result = new Promise<void>((resolve, reject) => this.pending.push({ events, resolve, reject }));
    // A short bounded acknowledgement window produces useful columnar batches even
    // when traffic is spread across several team queues. Bursts flush immediately.
    if (this.queuedCount >= flushThreshold && !this.flushing) void this.flush();
    else if (!this.timer && !this.flushing) this.timer = setTimeout(() => { void this.flush(); }, this.options.flushMs || 100);
    return result;
  }
  private flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    clearTimeout(this.timer); this.timer = undefined;
    const pending = this.pending.splice(0);
    if (!pending.length) return Promise.resolve();
    const flushedCount = this.queuedCount;
    this.queuedCount = 0;
    const maxPending = this.options.maxPending || 256;
    const maxBatchEvents = this.options.maxBatchEvents || 64;
    const flushThreshold = Math.min(maxBatchEvents, maxPending);
    const maxBatchBytes = this.options.maxBatchBytes || 64000;
    this.flushing = (async () => {
      try {
        const batches: QueueBatch<T>[] = [];
        const current = new Map<string, { batch: QueueBatch<T>; bytes: number }>();
        for (let i = 0; i < pending.length; i++) {
          const evs = pending[i]!.events;
          for (let j = 0; j < evs.length; j++) {
            const e = evs[j]!;
            const bytes = estimateEventBytes(e);
            let group = current.get(e.teamId);
            if (!group || group.batch.events.length >= maxBatchEvents || group.bytes + bytes > maxBatchBytes) {
              const batch = { id: crypto.randomUUID(), teamId: e.teamId, events: [] as T[] };
              batches.push(batch); group = { batch, bytes: 0 }; current.set(e.teamId, group);
            }
            group.batch.events.push(e); group.bytes += bytes;
          }
        }
        await this.options.beforeAppend?.(batches.length);
        let appended = false;
        try {
          await appendOrdered(this.queue, this.connection, batches, this.options.capacity || 2000);
          appended = true;
        } finally {
          this.options.afterAppend?.(batches.length, appended);
        }
        for (let i = 0; i < pending.length; i++) pending[i]!.resolve();
      } catch {
        const busy = new HttpError(503, 'Event queue unavailable; retry later');
        for (let i = 0; i < pending.length; i++) pending[i]!.reject(busy);
      } finally {
        this.count -= flushedCount; this.flushing = null;
        if (this.pending.length && !this.closed) {
          if (this.queuedCount >= flushThreshold) queueMicrotask(() => { void this.flush(); });
          else this.timer = setTimeout(() => { void this.flush(); }, 0);
        }
      }
    })();
    return this.flushing;
  }
  async status() {
    await this.queue.waitUntilReady();
    const keys = orderKeys(this.queue);
    const [counts, pending, headId, paused, progress] = await Promise.all([
      this.queue.getJobCounts('wait', 'active', 'delayed', 'failed'),
      this.connection.llen(keys.pending), this.connection.lindex(keys.pending, 0), this.queue.isPaused(),
      this.connection.hmget(this.queue.toKey('meta'), 'evumiLastCommittedBatch', 'evumiLastCommittedAt'),
    ]);
    const head = headId ? await this.queue.getJob(headId) : undefined;
    return { wait: counts.wait || 0, active: counts.active || 0, delayed: counts.delayed || 0, failed: counts.failed || 0,
      pending, headId, headState: head?.data?.id ? await head.getState() : headId ? 'missing' : null, paused,
      processingProgress: { lastCommittedBatch: progress[0], lastCommittedAt: progress[1] ? Number(progress[1]) : null, observedAt: Date.now() } };
  }
  /**
   * The recovery verdict of status() without its counts, in one round trip: readiness runs this on
   * every probe. Paused, failed jobs, or a head whose job data is gone all need an operator.
   */
  async health(connectMs?: number) {
    await connected(this.connection, connectMs);
    const keys = orderKeys(this.queue);
    const [failed, paused, head] = await this.connection.eval(verdict, 3, keys.pending, this.queue.toKey('failed'),
      this.queue.toKey('meta'), this.queue.toKey('')) as [number, number, number];
    if (paused || failed || !head) throw new RecoveryRequired();
  }
  async retryFailed() {
    const status = await this.status();
    if (status.headState === 'missing') throw new Error('Missing ingest head; restore queue data before recovery');
    await this.queue.pause();
    let retried = 0;
    // Redis errors/stall exhaustion can also fail a deferred successor. Recover those too,
    // in bounded pages; the durable head still decides which batch may reach DuckDB.
    for (;;) {
      const failed = await this.queue.getFailed(0, 49);
      if (!failed.length) break;
      for (const job of failed) {
        if (await turn(this.queue, this.connection, job.id!) === 'untracked')
          throw new Error('Untracked ingest job; drain with the previous worker before upgrading');
        await job.retry('failed', { resetAttemptsMade: true, resetAttemptsStarted: true });
        retried++;
      }
    }
    await this.connection.hdel(this.queue.toKey('meta'), 'evumiIntakeBlocked');
    await this.queue.resume();
    return { retried };
  }
  async close() {
    this.closed = true;
    while (this.flushing || this.pending.length) {
      clearTimeout(this.timer);
      this.timer = undefined;
      if (this.flushing) await this.flushing;
      if (this.pending.length) await this.flush();
    }
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.queue.close();
    if (this.connection.status === 'ready') await this.connection.quit();
    else this.connection.disconnect();
  }
  /** Drops the connection: waiting batches fail, so their senders are never told they were accepted. */
  abort() { this.closed = true; this.connection.disconnect(); }
}

export { Ga4Queue, ga4Worker, type Ga4Job } from './ga4';

export { IngestQueue, ingestWorker } from './teams';
export { BotQueue, BOT_QUEUE_CAPACITY, botWorker } from './bots';
export { NotificationQueue } from './notifications';
