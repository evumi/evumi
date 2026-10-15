import { Job, type Queue } from 'bullmq';
import type IORedis from 'ioredis';
import { HttpError, type IngestBatch } from '@evumi/shared';

// These keys are part of the ingest protocol, not disposable queue metrics.
export const orderKeys = (queue: Queue) => ({
  pending: queue.toKey('ingest-order'),
  members: queue.toKey('ingest-members'),
});

const enlist = `
if redis.call('EXISTS', KEYS[3]) == 0 then return redis.error_reply('Missing ingest job') end
if redis.call('HGET', KEYS[3], 'mizuCommitted') == '1' then return 0 end
if redis.call('SADD', KEYS[2], ARGV[1]) == 1 then redis.call('RPUSH', KEYS[1], ARGV[1]) end
return 1`;

/** BullMQ insertion and its FIFO position become visible in the same Redis transaction. */
export async function appendOrdered(queue: Queue<IngestBatch>, connection: IORedis, batches: IngestBatch[], capacity: number) {
  await queue.waitUntilReady(); // Includes loading the pinned BullMQ Redis scripts.
  const client = await queue.getBackend().client;
  connection.defineCommand('evumiEnlistV1', { numberOfKeys: 3, lua: enlist });
  const keys = orderKeys(queue);
  for (let attempt = 0; attempt < 8; attempt++) {
    await connection.watch(keys.pending, queue.toKey('meta'));
    try {
      if (await queue.isPaused() || await connection.llen(keys.pending) + batches.length > capacity)
        throw new HttpError(503, 'Event queue is paused or at capacity');
      const transaction = client.multi();
      for (const batch of batches) {
        const job = new Job(queue, 'events', batch, { ...queue.defaultJobOptions, jobId: batch.id }, batch.id);
        // Public Redis transaction API, also used by BullMQ FlowProducer. Keep the dependency pinned.
        await job.addJob(transaction);
        transaction.runCommand('evumiEnlistV1', [keys.pending, keys.members, queue.toKey(batch.id), batch.id]);
      }
      const results = await transaction.exec();
      if (results === null) continue; // Another producer/consumer changed the watched head.
      if (results.some(([error, value], i) => error || (i % 2 === 0 ? value !== batches[i / 2]!.id : value !== 1)))
        throw new Error('Ingest transaction did not complete');
      return;
    } finally {
      await connection.unwatch();
    }
  }
  throw new HttpError(503, 'Event queue is busy');
}

export async function turn(queue: Queue, connection: IORedis, id: string): Promise<'head' | 'committed' | 'wait' | 'untracked'> {
  const keys = orderKeys(queue);
  return await connection.eval(`
if redis.call('HGET', KEYS[3], 'mizuCommitted') == '1' then return 'committed' end
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 0 then return 'untracked' end
if redis.call('LINDEX', KEYS[1], 0) == ARGV[1] then return 'head' end
return 'wait'`, 3, keys.pending, keys.members, queue.toKey(id), id) as 'head' | 'committed' | 'wait' | 'untracked';
}

/** Only call after DuckDB COMMIT. The marker survives a crash before BullMQ acknowledges. */
export async function commitHead(queue: Queue, connection: IORedis, id: string) {
  const keys = orderKeys(queue);
  const result = await connection.eval(`
if redis.call('HGET', KEYS[3], 'mizuCommitted') == '1' then return 1 end
if redis.call('LINDEX', KEYS[1], 0) ~= ARGV[1] then return redis.error_reply('Ingest head changed') end
redis.call('HSET', KEYS[3], 'mizuCommitted', '1')
redis.call('LPOP', KEYS[1])
redis.call('SREM', KEYS[2], ARGV[1])
return 1`, 3, keys.pending, keys.members, queue.toKey(id), id);
  if (result !== 1) throw new Error('Ingest commit acknowledgement failed');
}
