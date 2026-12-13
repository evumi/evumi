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

const inspectOrder = `
local head = redis.call('LINDEX', KEYS[1], 0)
local headMissing = 0
if head and redis.call('HEXISTS', ARGV[1] .. head, 'data') == 0 then
  headMissing = 1
end
local blockedVal = redis.call('HGET', KEYS[2], 'evumiIntakeBlocked')
local blocked = (blockedVal and blockedVal ~= '') and 1 or 0
local length = redis.call('LLEN', KEYS[1])
return { headMissing, blocked, length }`;

const peekCoalesceLua = `
local head = redis.call('LINDEX', KEYS[1], 0)
if head ~= ARGV[1] then return {} end
local maxExtra = tonumber(ARGV[2]) or 0
local maxBytes = tonumber(ARGV[3]) or 0
if maxExtra <= 0 then return {} end
local prefix = ARGV[4]
local ids = redis.call('LRANGE', KEYS[1], 1, maxExtra)
local out = {}
local totalBytes = 0
for i = 1, #ids do
  local id = ids[i]
  local jobKey = prefix .. id
  if redis.call('HGET', jobKey, 'mizuCommitted') == '1' then break end
  if redis.call('ZSCORE', KEYS[2], id) ~= false then break end
  if redis.call('HEXISTS', jobKey, 'defa') == 1 then break end
  if redis.call('EXISTS', jobKey .. ':lock') == 1 then break end
  local data = redis.call('HGET', jobKey, 'data')
  if not data or data == '' then break end
  totalBytes = totalBytes + #data
  if maxBytes > 0 and totalBytes > maxBytes then break end
  out[#out + 1] = id
  out[#out + 1] = data
end
return out`;

const commitHeadsLua = `
local count = #ARGV - 1
if count <= 0 then return 0 end
local prefix = ARGV[1]
local startIdx = 1
while startIdx <= count do
  local id = ARGV[startIdx + 1]
  if redis.call('HGET', prefix .. id, 'mizuCommitted') == '1' then
    redis.call('HDEL', prefix .. id, 'defa')
    startIdx = startIdx + 1
  else
    break
  end
end
if startIdx > count then return count end
local remaining = count - startIdx + 1
local heads = redis.call('LRANGE', KEYS[1], 0, remaining - 1)
if #heads ~= remaining then return redis.error_reply('Ingest head changed') end
for i = 1, remaining do
  if heads[i] ~= ARGV[startIdx + i] then return redis.error_reply('Ingest head changed') end
end
for i = startIdx, count do
  local id = ARGV[i + 1]
  local jobKey = prefix .. id
  redis.call('HSET', jobKey, 'mizuCommitted', '1')
  redis.call('HDEL', jobKey, 'defa')
  redis.call('SREM', KEYS[2], id)
end
redis.call('LTRIM', KEYS[1], remaining, -1)
local clock = redis.call('TIME')
redis.call('HSET', KEYS[3], 'evumiLastCommittedBatch', ARGV[count + 1], 'evumiLastCommittedAt', clock[1] * 1000 + math.floor(clock[2] / 1000))
return count`;

const definedConnections = new WeakSet<IORedis>();
const definedWorkerConnections = new WeakSet<IORedis>();
function ensureOrderCommands(connection: IORedis) {
  if (definedConnections.has(connection)) return;
  connection.defineCommand("evumiEnlistV1", { numberOfKeys: 3, lua: enlist });
  connection.defineCommand("evumiInspectV1", { numberOfKeys: 2, lua: inspectOrder });
  definedConnections.add(connection);
}
function ensureWorkerOrderCommands(connection: IORedis) {
  if (definedWorkerConnections.has(connection)) return;
  connection.defineCommand("evumiPeekCoalesceV1", { numberOfKeys: 2, lua: peekCoalesceLua });
  connection.defineCommand("evumiCommitHeadsV1", { numberOfKeys: 3, lua: commitHeadsLua });
  definedWorkerConnections.add(connection);
}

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
  if (!targets.length) return;
  for (const { queue } of targets) await queue.waitUntilReady();
  const client = await targets[0]!.queue.getBackend().client;
  ensureOrderCommands(connection);
  for (let attempt = 0; attempt < 12; attempt++) {
    let execAttempted = false;
    const watchPromise = connection.watch(
      ...targets.flatMap(({ queue }) => [
        orderKeys(queue).pending,
        queue.toKey("meta"),
      ]),
    );
    try {
      const pipeline = connection.pipeline() as ReturnType<IORedis["pipeline"]> & {
        evumiInspectV1(pendingKey: string, metaKey: string, jobPrefix: string): unknown;
      };
      for (const { queue } of targets) {
        const keys = orderKeys(queue);
        pipeline.evumiInspectV1(keys.pending, queue.toKey("meta"), queue.toKey(""));
      }
      const [, inspections] = await Promise.all([watchPromise, pipeline.exec()]);
      if (!inspections || inspections.length !== targets.length)
        throw new Error("Unable to inspect ingest order");
      for (let i = 0; i < targets.length; i++) {
        const [error, state] = inspections[i]!;
        if (error || !Array.isArray(state))
          throw error || new Error("Unable to inspect ingest order");
        const [headMissing, blocked, length] = state as [number, number, number];
        const { queue, batches } = targets[i]!;
        if (headMissing) {
          await connection.hset(queue.toKey("meta"), "evumiIntakeBlocked", "1");
          await queue.pause();
          throw new HttpError(
            503,
            "Ingest head missing; restore this team queue",
          );
        }
        if (blocked || length + batches.length > capacity)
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
      // Redis EXEC automatically clears all WATCHed keys, so skip redundant UNWATCH after EXEC.
      execAttempted = true;
      const results = await transaction.exec();
      if (results === null) {
        if (attempt >= 2) await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 3)));
        continue; // Another producer/consumer changed the watched head.
      }
      if (
        results.some(
          ([error, value], i) =>
            error || (i % 2 === 0 ? value !== ids[i / 2] : value !== 1),
        )
      )
        throw new Error("Ingest transaction did not complete");
      return;
    } finally {
      if (!execAttempted) await connection.unwatch().catch(() => {});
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

/**
 * Peeks consecutive uncommitted, non-failed FIFO ledger successors immediately following `headId`
 * so the consumer can coalesce multiple batches into one DuckDB transaction.
 */
export async function peekCoalesce(
  queue: Queue,
  connection: IORedis,
  headId: string,
  maxExtraBatches: number,
  maxBytes: number,
): Promise<Array<{ id: string; rawData: string }>> {
  if (maxExtraBatches <= 0) return [];
  ensureWorkerOrderCommands(connection);
  const keys = orderKeys(queue);
  const raw = (await (
    connection as IORedis & {
      evumiPeekCoalesceV1(
        pendingKey: string,
        failedKey: string,
        headId: string,
        maxExtra: number,
        maxBytes: number,
        jobPrefix: string,
      ): Promise<string[]>;
    }
  ).evumiPeekCoalesceV1(
    keys.pending,
    queue.toKey("failed"),
    headId,
    maxExtraBatches,
    maxBytes,
    queue.toKey(""),
  )) as string[];
  const out: Array<{ id: string; rawData: string }> = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    out.push({ id: raw[i]!, rawData: raw[i + 1]! });
  }
  return out;
}

/** Only call after DuckDB COMMIT. Atomically marks and pops a contiguous prefix of the FIFO ledger. */
export async function commitHeads(
  queue: Queue,
  connection: IORedis,
  ids: readonly string[],
) {
  if (!ids.length) return;
  ensureWorkerOrderCommands(connection);
  const keys = orderKeys(queue);
  const result = await (
    connection as IORedis & {
      evumiCommitHeadsV1(
        pendingKey: string,
        membersKey: string,
        metaKey: string,
        jobPrefix: string,
        ...ids: string[]
      ): Promise<number>;
    }
  ).evumiCommitHeadsV1(
    keys.pending,
    keys.members,
    queue.toKey("meta"),
    queue.toKey(""),
    ...ids,
  );
  if (result !== ids.length) throw new Error("Ingest commit acknowledgement failed");
}

/** Only call after DuckDB COMMIT. The marker survives a crash before BullMQ acknowledges. */
export async function commitHead(
  queue: Queue,
  connection: IORedis,
  id: string,
) {
  await commitHeads(queue, connection, [id]);
}
