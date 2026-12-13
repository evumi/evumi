import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UnrecoverableError, Worker } from 'bullmq';
import { AnalyticsStore } from '../../analytics/src/index';
import type { Receipt } from '@evumi/shared';
import { estimateEventBytes, IngestQueue, ingestWorker, redis } from './index';
import { commitHead, commitHeads, orderKeys, peekCoalesce } from './order';

// Point this at a dedicated disposable Redis instance. Never flush a shared database.
const url = (process.env.EVUMI_QUEUE_TEST_REDIS || process.env.MIZU_QUEUE_TEST_REDIS);
if (url && !/^redis:\/\/(127\.0\.0\.1|localhost):\d+\/\d+$/.test(url)) throw new Error('Local isolated Redis URL required');
const integration = test.skipIf(!url);
const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const t = Date.UTC(2026, 9, 15);
const q = { teamId: 'team-order', siteId: 'site-order', start: t - 1, end: t + 86400000, timezone: 'UTC' };
function receipt(index: number): Receipt {
  return {
    id: crypto.randomUUID(), sequence: String(index), receivedAt: t + index * 1000,
    teamId: q.teamId, siteId: q.siteId, visitorId: 'visitor', previousVisitorId: 'previous',
    name: 'pageview', hostname: 'example.test', pathname: `/step-${index}`, referrer: '', source: 'Google', props: {},
    interactive: true, scrollDepth: null, engagementTime: 0, trackerVersion: 1,
    utmSource: '', utmMedium: '', utmCampaign: '', utmContent: '', utmTerm: '',
    browser: 'Chrome', os: 'Linux', device: 'Desktop', country: '', revenue: null,
  };
}
async function eventually(predicate: () => Promise<unknown>, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await predicate()) return; await Bun.sleep(25); }
  throw new Error('Timed out waiting for queue state');
}
function fixture(options: { attempts?: number; retryDelay?: number; capacity?: number } = {}) {
  const name = `evumi-test-${crypto.randomUUID()}`, dir = mkdtempSync(join(tmpdir(), 'evumi-order-'));
  const queue = new IngestQueue(url!, { name, retryDelay: 75, ...options });
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  cleanup.push(async () => {
    await queue.queue.obliterate({ force: true });
    const client = await queue.queue.getBackend().client, keys = orderKeys(queue.queue);
    await client.del(keys.pending, keys.members); await queue.close();
  });
  return { queue, name, dir };
}
async function database(dir: string) {
  const db = await AnalyticsStore.open(dir); cleanup.push(() => db.close()); return db;
}
function consumer(
  name: string,
  consume: Parameters<typeof ingestWorker<Receipt>>[1],
  extra: Parameters<typeof ingestWorker<Receipt>>[2] = {},
) {
  const worker = ingestWorker(url!, consume, { name, retryDelay: 50, lockDuration: 1000, stalledInterval: 1000, ...extra });
  cleanup.push(() => worker.close()); return worker;
}
async function verifySession(db: AnalyticsStore) {
  const overview = await db.overview(q);
  expect(overview).toMatchObject({ visitors: 1, visits: 1, pageviews: 3 });
  expect((await db.breakdown(q, 'entry_page')).rows[0]?.name).toBe('/step-1');
  expect((await db.breakdown(q, 'exit_page')).rows[0]?.name).toBe('/step-3');
  const funnel = await db.funnel(q, { mode: 'strict', windowMinutes: 0, counting: 'sessions', steps: [1, 2, 3].map(i => ({ name: `Step ${i}`, kind: 'page', match: 'exact', value: `/step-${i}` })) });
  expect(funnel.steps.map(step => step.count)).toEqual([1, 1, 1]);
}
integration('status waits for a new Redis connection before reading its ledger', async () => {
  const { queue } = fixture();
  expect(await queue.status()).toMatchObject({ pending: 0, failed: 0, paused: false, headId: null });
});
integration('delayed retries retain FIFO, committed redelivery is idempotent, legitimate repeats survive', async () => {
  const { queue, name, dir } = fixture(); const db = await database(dir);
  for (let i = 1; i <= 3; i++) await queue.enqueue([receipt(i)]);
  let failures = 2, commitFailure = true; const order: number[] = [];
  consumer(name, async batch => {
    const n = Number(batch.events[0]!.sequence);
    if (n === 1 && failures-- > 0) throw new Error('Injected unavailable storage');
    const result = await db.ingest(batch);
    if (!result.duplicate) order.push(n);
    if (n === 1 && commitFailure) { commitFailure = false; throw new Error('Injected acknowledgement loss after commit'); }
    return result;
  });
  await eventually(async () => (await queue.queue.getJobCounts('completed')).completed === 3);
  expect(order).toEqual([1, 2, 3]); await verifySession(db);
  expect((await queue.status()).pending).toBe(0);
  // Same payload with a new receipt ID is a real repeated click, not delivery deduplication.
  await queue.enqueue([receipt(3)]);
  await eventually(async () => (await queue.queue.getJobCounts('completed')).completed === 4);
  expect((await db.overview(q)).pageviews).toBe(4);
}, 20000);

for (const stage of ['before-commit', 'after-commit']) integration(`SIGKILL ${stage} recovers stalled head before newer batches`, async () => {
  const { queue, name, dir } = fixture();
  for (let i = 1; i <= 3; i++) await queue.enqueue([receipt(i)]);
  const child = Bun.spawn([process.execPath, join(import.meta.dir, '../test-fixtures/crash-worker.ts'), url!, name, dir, stage], { stdout: 'pipe', stderr: 'pipe' });
  let alive = true;
  cleanup.push(async () => { if (alive) { child.kill(9); await child.exited; } });
  const reader = child.stdout.getReader();
  const marker = await Promise.race([reader.read(), Bun.sleep(10000).then(() => { throw new Error('Child did not reach crash point'); })]);
  expect(new TextDecoder().decode(marker.value)).toContain('CRASH_POINT');
  child.kill(9); await child.exited; alive = false;
  const db = await database(dir), attempts: number[] = [];
  consumer(name, async batch => { attempts.push(Number(batch.events[0]!.sequence)); return db.ingest(batch); });
  await eventually(async () => (await queue.queue.getJobCounts('completed')).completed === 3);
  expect(attempts).toEqual([1, 2, 3]); await verifySession(db);
}, 20000);

integration('crash after durable commit marker before BullMQ completion safely skips old work', async () => {
  const { queue, name, dir } = fixture(); const db = await database(dir);
  for (let i = 1; i <= 3; i++) await queue.enqueue([receipt(i)]);
  const connection = redis(url!, true);
  const manual = new Worker(name, undefined, { connection, autorun: false, lockDuration: 1000 });
  const job = await manual.getNextJob('crash-test-token');
  expect(job).toBeDefined(); await db.ingest(job!.data);
  await commitHead(queue.queue, connection, job!.id!);
  await manual.close(true); await connection.quit();
  const attempts: number[] = [];
  consumer(name, async batch => { attempts.push(Number(batch.events[0]!.sequence)); return db.ingest(batch); });
  await eventually(async () => (await queue.queue.getJobCounts('completed')).completed === 3);
  expect(attempts).toEqual([2, 3]); await verifySession(db);
}, 20000);

integration('exhausted head pauses consumption but buffers intake across restart and repair', async () => {
  const { queue, name, dir } = fixture({ attempts: 2 }); const db = await database(dir);
  for (let i = 1; i <= 3; i++) await queue.enqueue([receipt(i)]);
  let broken = true; const order: number[] = [];
  const first = consumer(name, async batch => {
    if (broken) throw new Error('Injected persistent fault');
    order.push(Number(batch.events[0]!.sequence)); return db.ingest(batch);
  });
  await eventually(async () => (await queue.status()).paused);
  expect((await queue.status()).headState).toBe('failed');
  expect((await queue.status()).pending).toBe(3);
  await expect(queue.health()).rejects.toThrow('recovery');
  await queue.enqueue([receipt(4)]);
  expect((await queue.status()).pending).toBe(4);
  expect(order).toEqual([]);
  await first.close(); cleanup.pop(); broken = false;
  consumer(name, async batch => { order.push(Number(batch.events[0]!.sequence)); return db.ingest(batch); });
  expect((await queue.status()).paused).toBe(true);
  expect((await queue.retryFailed()).retried).toBe(1);
  await eventually(async () => (await queue.queue.getJobCounts('completed')).completed === 4);
  expect(order).toEqual([1, 2, 3, 4]);
  expect(await db.overview(q)).toMatchObject({visitors:1,visits:1,pageviews:4});
}, 20000);

integration('a new Redis lease writer retries a stalled head and resumes the queue', async () => {
  const ownership = process.env.EVUMI_OWNERSHIP;
  process.env.EVUMI_OWNERSHIP = 'redis';
  cleanup.push(() => {
    if (ownership === undefined) delete process.env.EVUMI_OWNERSHIP;
    else process.env.EVUMI_OWNERSHIP = ownership;
  });
  const { queue, name, dir } = fixture(); const db = await database(dir);
  for (let i = 1; i <= 3; i++) await queue.enqueue([receipt(i)]);
  // Simulates writers dying under the head until BullMQ gives up on it, and the pause that follows.
  const dead = new Worker(name, null, { connection: redis(url!, true) });
  const token = crypto.randomUUID();
  const head = (await dead.getNextJob(token))!;
  // BullMQ's own stall failure is final regardless of attempts; this error is too.
  await head.moveToFailed(new UnrecoverableError('job stalled more than allowable limit'), token, false);
  await dead.close();
  await queue.queue.pause();
  expect((await queue.status()).headState).toBe('failed');
  const order: number[] = [];
  consumer(name, async batch => { order.push(Number(batch.events[0]!.sequence)); return db.ingest(batch); });
  await eventually(async () => (await queue.queue.getJobCounts('completed')).completed === 3);
  expect(order).toEqual([1, 2, 3]);
  expect((await queue.status()).paused).toBe(false);
  await verifySession(db);
}, 20000);

integration('untracked legacy jobs stop the queue instead of silently bypassing ordering', async () => {
  const { queue, name } = fixture();
  await queue.queue.add('events', { id: 'legacy-batch', teamId: q.teamId, events: [receipt(1)] }, { jobId: 'legacy-batch' });
  let consumed = false; consumer(name, async () => { consumed = true; });
  await eventually(async () => (await queue.status()).failed === 1);
  expect(consumed).toBe(false); expect((await queue.status()).paused).toBe(true);
  await expect(queue.retryFailed()).rejects.toThrow('Untracked');
}, 15000);

integration('concurrent producers enforce capacity without orphaning accepted batches', async () => {
  const { queue, name } = fixture({ capacity: 3 });
  const other = new IngestQueue(url!, { name, capacity: 3 }); cleanup.push(() => other.close());
  await queue.enqueue([receipt(1)]); await other.enqueue([receipt(2)]);
  const results = await Promise.allSettled([queue.enqueue([receipt(3)]), other.enqueue([receipt(4)])]);
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  expect((await queue.status()).pending).toBe(3);
  const counts = await queue.queue.getJobCounts('wait'); expect(counts.wait).toBe(3);
  const processed: string[] = []; consumer(name, async batch => { processed.push(batch.id); });
  await eventually(async () => (await queue.queue.getJobCounts('completed')).completed === 3);
  expect(new Set(processed).size).toBe(3); expect((await queue.status()).pending).toBe(0);
}, 20000);

integration('a missing durable head blocks intake and successors instead of silently waiting forever', async () => {
  const { queue, name } = fixture();
  await queue.enqueue([receipt(1)]); await queue.enqueue([receipt(2)]);
  const head = (await queue.status()).headId!;
  const connection = redis(url!, true);
  await connection.del(queue.queue.toKey(head)); await connection.quit();
  let consumed = false;
  consumer(name, async () => { consumed = true; });
  await expect(queue.enqueue([receipt(3)])).rejects.toThrow();
  await eventually(async () => (await queue.status()).paused);
  expect(consumed).toBe(false);
  expect((await queue.status()).headState).toBe('missing');
  await expect(queue.retryFailed()).rejects.toThrow('Missing');
});


integration('temporary storage failures retry past the normal budget and keep accepting durable events', async () => {
  const {queue,name,dir} = fixture({attempts:1});
  const db = await database(dir);
  await queue.enqueue([receipt(1)]);
  let unavailable = true, failures = 0;
  const order: number[] = [];
  consumer(name, async batch => {
    if(unavailable) { failures++; throw new Error('IO Error: temporary backend unavailable'); }
    order.push(Number(batch.events[0]!.sequence));
    return db.ingest(batch);
  });
  await eventually(()=>Promise.resolve(failures>=3));
  await queue.enqueue([receipt(2)]);
  await queue.enqueue([receipt(3)]);
  expect(await queue.status()).toMatchObject({pending:3,failed:0,paused:false});
  unavailable = false;
  await eventually(async()=>(await queue.status()).pending===0);
  expect(order).toEqual([1,2,3]);
  await verifySession(db);
}, 20000);

integration('consumer batch coalescing merges contiguous FIFO batches atomically and isolates poison successors', async () => {
  const { queue, name, dir } = fixture({ attempts: 1 });
  const db = await database(dir);
  // Enqueue 6 distinct ordered batches while consumer is offline.
  for (let i = 1; i <= 6; i++) await queue.enqueue([receipt(i)]);
  expect((await queue.status()).pending).toBe(6);

  const coalescedSizes: number[] = [];
  consumer(
    name,
    async (batch) => db.ingest(batch),
    {
      coalesceMaxEvents: 64,
      coalesceMaxBatches: 16,
      consumeMany: async (batches) => {
        coalescedSizes.push(batches.length);
        return db.ingestMany(batches);
      },
    },
  );
  await eventually(async () => (await queue.status()).pending === 0 && (await queue.queue.getJobCounts('completed')).completed === 6);
  // All 6 batches coalesced into a single DuckDB transaction!
  expect(coalescedSizes).toEqual([6]);
  expect(await db.overview(q)).toMatchObject({ visitors: 1, visits: 1, pageviews: 6 });

  // Poison successor isolation: enqueue 3 batches where batch #2 is poison -> #1 commits, #2 fails & pauses, #3 stays buffered!
  const { queue: q2, name: n2, dir: d2 } = fixture({ attempts: 1 });
  const db2 = await database(d2);
  await q2.enqueue([receipt(1)]);
  await q2.enqueue([{ ...receipt(2), hostname: null as unknown as string }]);
  await q2.enqueue([receipt(3)]);
  let poisonFixed = false;
  const w2 = consumer(
    n2,
    async (batch) => {
      if (poisonFixed && batch.events[0]!.hostname === null) {
        return db2.ingest({ ...batch, events: [{ ...batch.events[0]!, hostname: 'fixed.test' }] });
      }
      return db2.ingest(batch);
    },
    {
      coalesceMaxEvents: 64,
      coalesceMaxBatches: 16,
      consumeMany: async (batches) => {
        const sanitized = poisonFixed
          ? batches.map((b) => ({
              ...b,
              events: b.events.map((e) => (e.hostname === null ? { ...e, hostname: 'fixed.test' } : e)),
            }))
          : batches;
        return db2.ingestMany(sanitized);
      },
    },
  );
  await eventually(async () => (await q2.status()).paused);
  // Healthy batch #1 committed via head fallback; poison batch #2 is head in failed state; #3 buffered!
  expect((await q2.status()).pending).toBe(2);
  expect((await q2.status()).headState).toBe('failed');
  expect(await db2.overview(q)).toMatchObject({ pageviews: 1 });

  poisonFixed = true;
  await q2.retryFailed();
  await eventually(async () => (await q2.status()).pending === 0);
  expect(await db2.overview(q)).toMatchObject({ pageviews: 3 });
  await w2.close(); cleanup.pop();
}, 20000);

test('estimateEventBytes conservatively bounds UTF-8 multi-byte keys and JSON control-char escapes', () => {
  const tricky = {
    teamId: 't1',
    siteId: 's1',
    props: {
      '中文属性键名称测试': '控制字符\x01\x02\x03"quotes"\\backslash\\',
      nested: { deep: '日本語テスト文字列' },
    },
  };
  const actual = Buffer.byteLength(JSON.stringify(tricky));
  expect(estimateEventBytes(tricky)).toBeGreaterThanOrEqual(actual);
});

integration('review regressions: commitHeads idempotency, defa skip, OOM head fallback, multi-team wait drain', async () => {
  // 1. H1 (commitHeads multi-batch idempotency) + C2 (peekCoalesce skips defa) + M3c (maxBytes enforced on first successor)
  const { queue, name } = fixture({ attempts: 1 });
  for (let i = 1; i <= 4; i++) await queue.enqueue([receipt(i)]);
  const conn = redis(url!, true);
  cleanup.push(async () => { await conn.quit(); });
  const ids = await conn.lrange(orderKeys(queue.queue).pending, 0, -1);
  expect(ids).toHaveLength(4);

  // Byte budget too small for first successor must return [] (M3c)
  expect(await peekCoalesce(queue.queue, conn, ids[0]!, 3, 10)).toEqual([]);

  // Mark job #3 with BullMQ `defa` (stalled exhaustion) -> peekCoalesce stops BEFORE #3 (C2)
  await conn.hset(queue.queue.toKey(ids[2]!), 'defa', 'job stalled more than allowable limit');
  const peeked = await peekCoalesce(queue.queue, conn, ids[0]!, 3, 10_000_000);
  expect(peeked.map((p) => p.id)).toEqual([ids[1]!]);

  // Multi-batch commitHeads is idempotent on replay AND clears `defa` (H1 + C2)
  await commitHeads(queue.queue, conn, [ids[0]!, ids[1]!]);
  await expect(commitHeads(queue.queue, conn, [ids[0]!, ids[1]!])).resolves.toBeUndefined();
  // Prefix already committed ([ids[1]]) + fresh successor ([ids[2]]) commits cleanly & strips `defa`!
  await expect(commitHeads(queue.queue, conn, [ids[1]!, ids[2]!])).resolves.toBeUndefined();
  expect(await conn.hexists(queue.queue.toKey(ids[2]!), 'defa')).toBe(0);

  // 2. H5: Coalesced Out of Memory Error falls back to single head batch instead of livelocking
  const { queue: qOom, name: nOom, dir: dOom } = fixture({ attempts: 1 });
  const dbOom = await database(dOom);
  for (let i = 1; i <= 4; i++) await qOom.enqueue([receipt(i)]);
  let oomHits = 0;
  consumer(
    nOom,
    async (batch) => dbOom.ingest(batch),
    {
      coalesceMaxEvents: 64,
      coalesceMaxBatches: 16,
      consumeMany: async () => {
        oomHits++;
        throw new Error('Out of Memory Error: failed to allocate block');
      },
    },
  );
  await eventually(async () => (await qOom.status()).pending === 0);
  expect(oomHits).toBeGreaterThanOrEqual(1);
  expect(await dbOom.overview(q)).toMatchObject({ pageviews: 4 });

  // 3. C1: Multi-team ingestWorker drains coalesced wait/delayed jobs cleanly instead of stranding them when ingest-order hits 0
  const ns = `evumi-c1-${crypto.randomUUID().slice(0, 8)}`;
  const teamQ = new IngestQueue(url!, { namespace: ns, flushMs: 5, maxBatchEvents: 1 });
  cleanup.push(async () => { await teamQ.close(); });
  for (let i = 1; i <= 4; i++) {
    await teamQ.enqueue([{ ...receipt(i), teamId: 'team-alpha', siteId: 'site-a' }]);
    await teamQ.enqueue([{ ...receipt(i), teamId: 'team-beta', siteId: 'site-b' }]);
  }
  const teamSeen: string[] = [];
  const tw = ingestWorker(
    url!,
    async (batch) => { teamSeen.push(...batch.events.map((e) => `${batch.teamId}:${e.sequence}`)); },
    {
      namespace: ns,
      maxWorkers: 1,
      quantumMs: 50,
      coalesceMaxBatches: 16,
      consumeMany: async (batches) => {
        for (const b of batches) teamSeen.push(...b.events.map((e) => `${b.teamId}:${e.sequence}`));
      },
    },
  );
  cleanup.push(async () => { await tw.close(); });
  await eventually(async () => {
    const st = await teamQ.status();
    return st.pending === 0 && st.wait === 0 && st.delayed === 0 && st.active === 0;
  }, 15000);
  expect(teamSeen).toHaveLength(8);
}, 25000);
