import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UnrecoverableError, Worker } from 'bullmq';
import { AnalyticsStore } from '../../analytics/src/index';
import type { Receipt } from '@evumi/shared';
import { IngestQueue, ingestWorker, redis } from './index';
import { commitHead, orderKeys } from './order';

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
function consumer(name: string, consume: Parameters<typeof ingestWorker<Receipt>>[1]) {
  const worker = ingestWorker(url!, consume, { name, retryDelay: 50, lockDuration: 1000, stalledInterval: 1000 });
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
