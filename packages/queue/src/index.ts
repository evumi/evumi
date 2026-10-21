import { DelayedError, Queue, UnrecoverableError, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { HttpError, type Receipt, type QueueEvent, type QueueBatch } from '@evumi/shared';
import { appendOrdered, commitHead, orderKeys, turn } from './order';
export { ImportQueue, importWorker, type ImportJob } from './imports';
export const queueName = 'mizu-ingest-v1';
export type Options = { flushMs?: number; maxBatchBytes?: number; removeCompleted?: boolean; beforeAppend?: () => Promise<void>; name?: string; attempts?: number; retryDelay?: number; capacity?: number; lockDuration?: number; stalledInterval?: number };
export function redis(url: string, worker = false) {
  return new IORedis(url, { maxRetriesPerRequest: worker ? null : 1, enableOfflineQueue: worker, connectTimeout: 5000 });
}
export function orderedWorker<T extends QueueEvent = Receipt>(url: string, consume: (batch: QueueBatch<NoInfer<T>>) => Promise<unknown>, options: Options = {}) {
  const connection = redis(url, true);
  connection.on('error', () => {});
  const queue = new Queue<QueueBatch<T>>(options.name || queueName, { connection });
  queue.on('error', () => {});
  const worker = new Worker<QueueBatch<T>>(options.name || queueName, async (job, token) => {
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
    let result: unknown;
    try { result = await consume(job.data); }
    catch (error) {
      // Storage outages must not exhaust the poison-batch retry budget. Keep the
      // durable head and back off; intake continues while Redis has capacity.
      if (error instanceof HttpError && error.status === 503 ||
          error instanceof Error && /^(IO|HTTP|Connection|Out of Memory) Error:/i.test(error.message)) {
        const delay = Math.min(30000, (options.retryDelay || 1000) * 2 ** Math.min(job.attemptsStarted - 1, 5));
        await job.moveToDelayed(Date.now() + delay, token);
        throw new DelayedError();
      }
      throw error;
    }
    await commitHead(queue, connection, job.id!);
    return result;
  }, { connection, concurrency: 1,
    ...(options.lockDuration ? { lockDuration: options.lockDuration } : {}),
    ...(options.stalledInterval ? { stalledInterval: options.stalledInterval } : {}),
  });
  worker.on('error', () => console.error('Ingestion worker connection error'));
  worker.on('failed', job => {
    console.error('Ingestion batch failed', job?.id);
    // A poison head stops consumption, not durable intake. Retry explicitly after repair.
    void job?.getState().then(state => state === 'failed' ? queue.pause() : undefined)
      .catch(() => console.error('Unable to pause failed ingestion queue'));
  });
  return { worker, connection, close: async () => { await worker.close(); await queue.close(); await connection.quit(); } };
}
type Pending<T extends QueueEvent> = { events: T[]; resolve: () => void; reject: (error: unknown) => void };
export class OrderedIngestQueue<T extends QueueEvent = Receipt> {
  readonly queue: Queue<QueueBatch<T>>;
  private connection: IORedis;
  private pending: Pending<T>[] = [];
  private count = 0;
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
    if (this.closed || this.count + events.length > 256) return Promise.reject(new HttpError(503, 'Event queue is busy'));
    this.count += events.length;
    const result = new Promise<void>((resolve, reject) => this.pending.push({ events, resolve, reject }));
    // A short bounded acknowledgement window produces useful columnar batches even
    // when traffic is spread across several team queues. Bursts flush immediately.
    if (!this.timer && !this.flushing) this.timer = setTimeout(() => { void this.flush(); }, this.options.flushMs || 100);
    if (this.pending.reduce((n, p) => n + p.events.length, 0) >= 64 && !this.flushing) void this.flush();
    return result;
  }
  private flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    clearTimeout(this.timer); this.timer = undefined;
    const pending = this.pending.splice(0);
    if (!pending.length) return Promise.resolve();
    this.flushing = (async () => {
      try {
        const batches: QueueBatch<T>[] = [];
        const current = new Map<string, { batch: QueueBatch<T>; bytes: number }>();
        for (const e of pending.flatMap(p => p.events)) {
          const bytes = Buffer.byteLength(JSON.stringify(e));
          let group = current.get(e.teamId);
          if (!group || group.batch.events.length >= 64 || group.bytes + bytes > (this.options.maxBatchBytes || 64000)) {
            const batch = { id: crypto.randomUUID(), teamId: e.teamId, events: [] as T[] };
            batches.push(batch); group = { batch, bytes: 0 }; current.set(e.teamId, group);
          }
          group.batch.events.push(e); group.bytes += bytes;
        }
        await this.options.beforeAppend?.();
        await appendOrdered(this.queue, this.connection, batches, this.options.capacity || 2000);
        pending.forEach(p => p.resolve());
      } catch {
        pending.forEach(p => p.reject(new HttpError(503, 'Event queue unavailable; retry later')));
      } finally {
        this.count -= pending.reduce((n, p) => n + p.events.length, 0); this.flushing = null;
        if (this.pending.length) this.timer = setTimeout(() => { void this.flush(); }, 0);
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
  async health() {
    const status = await this.status();
    if (status.paused || status.failed || status.headState === 'missing') throw new HttpError(503, 'Ingestion requires recovery');
    return status;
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
    this.closed = true; clearTimeout(this.timer);
    if (this.flushing) await this.flushing;
    if (this.pending.length) await this.flush();
    await this.queue.close();
    if (this.connection.status === 'ready') await this.connection.quit();
    else this.connection.disconnect();
  }
}

export { Ga4Queue, ga4Worker, type Ga4Job } from './ga4';

export { IngestQueue, ingestWorker } from './teams';
export { BotQueue, botWorker } from './bots';
export { NotificationQueue } from './notifications';
