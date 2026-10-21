import { Job, type Queue } from "bullmq";
import type IORedis from "ioredis";
import { HttpError, type QueueEvent, type QueueBatch } from "@evumi/shared";

// These keys are part of the ingest protocol, not disposable queue metrics.
export const orderKeys = (queue: Queue) => ({
  pending: queue.toKey("ingest-order"),
  members: queue.toKey("ingest-members"),
});

const enlist = `
if redis.call('EXISTS', KEYS[3]) == 0 then return redis.error_reply('Missing ingest job') end
if redis.call('HGET', KEYS[3], 'mizuCommitted') == '1' then return 0 end
if redis.call('SADD', KEYS[2], ARGV[1]) == 1 then redis.call('RPUSH', KEYS[1], ARGV[1]) end
return 1`;

/** BullMQ insertion and its FIFO position become visible in the same Redis transaction. */
export async function appendOrdered<T extends QueueEvent>(
  queue: Queue<QueueBatch<T>>,
  connection: IORedis,
  batches: QueueBatch<T>[],
  capacity: number,
) {
  return appendAcrossQueues(connection, [{ queue, batches }], capacity);
}

/** All queues must use this same dedicated connection. Fan-out is all-or-none on capacity checks. */
export async function appendAcrossQueues<T extends QueueEvent>(
  connection: IORedis,
  targets: { queue: Queue<QueueBatch<T>>; batches: QueueBatch<T>[] }[],
  capacity: number,
) {
  for (const { queue } of targets) await queue.waitUntilReady();
  const client = await targets[0]!.queue.getBackend().client;
  connection.defineCommand("evumiEnlistV1", { numberOfKeys: 3, lua: enlist });
  for (let attempt = 0; attempt < 8; attempt++) {
    await connection.watch(
      ...targets.flatMap(({ queue }) => [
        orderKeys(queue).pending,
        queue.toKey("meta"),
      ]),
    );
    try {
      for (const { queue, batches } of targets) {
        const keys = orderKeys(queue);
        const head = await connection.lindex(keys.pending, 0);
        if (head && !(await connection.hexists(queue.toKey(head), "data"))) {
          await connection.hset(queue.toKey('meta'), 'evumiIntakeBlocked', '1');
          await queue.pause();
          throw new HttpError(
            503,
            "Ingest head missing; restore this team queue",
          );
        }
        if (
          (await connection.hget(queue.toKey('meta'), 'evumiIntakeBlocked')) ||
          (await connection.llen(keys.pending)) + batches.length > capacity
        )
          throw new HttpError(503, "Event queue requires repair or is at capacity");
      }
      const transaction = client.multi();
      const ids: string[] = [];
      for (const { queue, batches } of targets) {
        const keys = orderKeys(queue);
        for (const batch of batches) {
          const job = new Job(
            queue,
            "events",
            batch,
            { ...queue.defaultJobOptions, jobId: batch.id },
            batch.id,
          );
          // Public Redis transaction API, also used by BullMQ FlowProducer. Keep the dependency pinned.
          await job.addJob(transaction);
          transaction.runCommand("evumiEnlistV1", [
            keys.pending,
            keys.members,
            queue.toKey(batch.id),
            batch.id,
          ]);
          ids.push(batch.id);
        }
      }
      const results = await transaction.exec();
      if (results === null) continue; // Another producer/consumer changed the watched head.
      if (
        results.some(
          ([error, value], i) =>
            error || (i % 2 === 0 ? value !== ids[i / 2] : value !== 1),
        )
      )
        throw new Error("Ingest transaction did not complete");
      return;
    } finally {
      await connection.unwatch();
    }
  }
  throw new HttpError(503, "Event queue is busy");
}

export async function turn(
  queue: Queue,
  connection: IORedis,
  id: string,
): Promise<"head" | "committed" | "wait" | "untracked"> {
  const keys = orderKeys(queue);
  return (await connection.eval(
    `
if redis.call('HGET', KEYS[3], 'mizuCommitted') == '1' then return 'committed' end
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 0 then return 'untracked' end
local head = redis.call('LINDEX', KEYS[1], 0)
if head == ARGV[1] then return 'head' end
if head and redis.call('HEXISTS', ARGV[2] .. head, 'data') == 0 then return 'untracked' end
return 'wait'`,
    3,
    keys.pending,
    keys.members,
    queue.toKey(id),
    id,
    queue.toKey(""),
  )) as "head" | "committed" | "wait" | "untracked";
}

/** Only call after DuckDB COMMIT. The marker survives a crash before BullMQ acknowledges. */
export async function commitHead(
  queue: Queue,
  connection: IORedis,
  id: string,
) {
  const keys = orderKeys(queue);
  const result = await connection.eval(
    `
if redis.call('HGET', KEYS[3], 'mizuCommitted') == '1' then return 1 end
if redis.call('LINDEX', KEYS[1], 0) ~= ARGV[1] then return redis.error_reply('Ingest head changed') end
redis.call('HSET', KEYS[3], 'mizuCommitted', '1')
redis.call('LPOP', KEYS[1])
redis.call('SREM', KEYS[2], ARGV[1])
local clock = redis.call('TIME')
redis.call('HSET', KEYS[4], 'evumiLastCommittedBatch', ARGV[1], 'evumiLastCommittedAt', clock[1] * 1000 + math.floor(clock[2] / 1000))
return 1`,
    4,
    keys.pending,
    keys.members,
    queue.toKey(id),
    queue.toKey('meta'),
    id,
  );
  if (result !== 1) throw new Error("Ingest commit acknowledgement failed");
}
