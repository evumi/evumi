import { afterEach, expect, test } from 'bun:test';
import { connect, createServer, type Socket } from 'node:net';
import { IngestQueue, redis } from '@evumi/queue';
import { HttpError, type Receipt } from '@evumi/shared';
import { createIntakeHandler } from './intake';
import { healthModule } from './module/health';
import { readiness } from './services/readiness';
import type { ServerServices } from './services';

// Point this at a dedicated disposable Redis instance. Never flush a shared database.
const url = process.env.EVUMI_QUEUE_TEST_REDIS;
if (url && !/^redis:\/\/(127\.0\.0\.1|localhost):\d+\/\d+$/.test(url)) throw new Error('Local isolated Redis URL required');
const integration = test.skipIf(!url);
const cleanup: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const capture = () => { const lines: string[] = []; return { lines, log: { error: (...parts: unknown[]) => void lines.push(parts.join(' ')) } }; };
const classifier = { stats: () => ({}) };
function app(queue: { health(connectMs?: number): Promise<unknown> }, options: Parameters<typeof healthModule>[1] = {}) {
  const module = healthModule({ queue, classifier, analytics: async () => ({}) } as unknown as ServerServices, options);
  return async () => {
    const started = performance.now();
    const response = await module.handle(new Request('http://evumi.test/health/ready'));
    return { status: response.status, body: await response.json() as { status: string; reason?: string }, ms: performance.now() - started };
  };
}

test('each failure is reported as a category, logged once, and never with the error text', async () => {
  const secret = 'redis://default:hunter2-password@redis-primary.internal:6379/0 10.4.5.6';
  let fault: unknown;
  const { lines, log } = capture();
  const ready = app({ async health() { if (fault) throw fault; } }, { log });
  expect(await ready()).toMatchObject({ status: 200, body: { status: 'ready' } });
  expect(lines).toEqual([]);
  for (const [error, reason] of [
    [Object.assign(new Error(`connect ECONNREFUSED ${secret}`), { code: 'ECONNREFUSED' }), 'redis_unreachable'],
    [Object.assign(new Error(`getaddrinfo ENOTFOUND ${secret}`), { code: 'ENOTFOUND' }), 'redis_unreachable'],
    [Object.assign(new Error(`Reached the max retries per request limit ${secret}`), { name: 'MaxRetriesPerRequestError' }), 'redis_unreachable'],
    [new Error("Stream isn't writeable and enableOfflineQueue options is false"), 'redis_unreachable'],
    [Object.assign(new Error(`NOAUTH ${secret}`), { name: 'ReplyError' }), 'unknown'],
    [new Error(`unexpected ${secret}`), 'unknown'],
    [new HttpError(503, `Ingestion requires recovery ${secret}`), 'unknown'],
    [secret, 'unknown'],
  ] as const) {
    fault = error;
    lines.length = 0;
    for (let probe = 0; probe < 3; probe++) expect(await ready()).toMatchObject({ status: 503, body: { status: 'not-ready', reason } });
    fault = undefined;
    expect((await ready()).status).toBe(200);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(new RegExp(`^Readiness failed \\(repeats are not logged\\): role=app reason=${reason} ms=\\d+$`));
    expect(lines[1]).toMatch(/^Readiness recovered: role=app after 3 failed checks in \d+ ms$/);
    expect(lines.join('\n')).not.toMatch(/hunter2|redis-primary|10\.4\.5\.6|redis:\/\/|6379/);
  }
});

test('a changed reason is logged again; an unchanged one is not', async () => {
  let fault: unknown = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
  const { lines, log } = capture();
  const ready = readiness({ role: 'app', queue: { async health() { if (fault) throw fault; } }, log });
  await ready(); await ready();
  fault = new Error('other');
  await ready(); await ready();
  expect(lines.map(line => /reason=(\w+)/.exec(line)?.[1])).toEqual(['redis_unreachable', 'unknown']);
});

test('a hanging check answers at its deadline and is not started again per probe', async () => {
  let calls = 0, hanging = true, release = () => {};
  const { lines, log } = capture();
  const ready = app({ health: () => { calls++; return hanging ? new Promise<void>(resolve => { release = resolve; }) : Promise.resolve(); } }, { deadlineMs: 80, log });
  for (let probe = 0; probe < 3; probe++) {
    const result = await ready();
    expect(result).toMatchObject({ status: 503, body: { reason: 'redis_timeout' } });
    expect(result.ms).toBeGreaterThanOrEqual(70);
    expect(result.ms).toBeLessThan(400);
  }
  expect(calls).toBe(1);
  expect(lines).toHaveLength(1);
  hanging = false;
  release();
  await Bun.sleep(5);
  expect((await ready()).status).toBe(200);
  expect(calls).toBe(2);
  expect(lines).toHaveLength(2);
});

test('the default deadline stays under a two second probe and the connect budget under the deadline', async () => {
  const budgets: unknown[] = [];
  const started = performance.now();
  const result = await readiness({ role: 'app', queue: { health: budget => { budgets.push(budget); return new Promise(() => {}); } }, log: capture().log })();
  expect(result).toMatchObject({ ready: false, reason: 'redis_timeout' });
  expect(performance.now() - started).toBeGreaterThanOrEqual(1450);
  expect(performance.now() - started).toBeLessThan(1900);
  expect(budgets).toEqual([750]);
});

test('an intake replica names its directory when the queue is healthy', async () => {
  const { lines, log } = capture();
  let directory: () => Promise<boolean> = async () => false;
  let fault: unknown;
  const handler = createIntakeHandler({
    config: { appUrl: 'https://evumi.test' }, classifier, getPeer: () => undefined,
    queue: { async health() { if (fault) throw fault; }, async enqueue(_: Receipt[]) {} },
    directory: { load: async () => null, ready: () => directory() }, readiness: { deadlineMs: 80, log },
  } as unknown as Parameters<typeof createIntakeHandler>[0]);
  const probe = async (path = '/health/ready') => {
    const response = await handler(new Request(`https://intake.example.test${path}`));
    return { status: response.status, body: path === '/health/ready' ? await response.json() : await response.text() };
  };
  expect(await probe()).toEqual({ status: 503, body: { status: 'not-ready', role: 'intake', reason: 'intake_directory' } });
  expect(await probe('/_evumi/ready')).toEqual({ status: 503, body: 'not ready' });
  directory = async () => { throw new Error('primary at 10.4.5.6 refused'); };
  expect((await probe()).body).toMatchObject({ reason: 'intake_directory' });
  directory = () => new Promise(() => {});
  expect((await probe()).body).toMatchObject({ reason: 'intake_directory' });
  expect(lines).toEqual([expect.stringMatching(/^Readiness failed \(repeats are not logged\): role=intake reason=intake_directory ms=\d+$/)]);
});

test('an intake replica reports the queue before its directory and recovers', async () => {
  const { lines, log } = capture();
  let fault: unknown = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
  let asked = 0;
  const handler = createIntakeHandler({
    config: { appUrl: 'https://evumi.test' }, classifier, getPeer: () => undefined,
    queue: { async health() { if (fault) throw fault; }, async enqueue(_: Receipt[]) {} },
    directory: { load: async () => null, ready: async () => { asked++; return true; } }, readiness: { log },
  } as unknown as Parameters<typeof createIntakeHandler>[0]);
  const first = await handler(new Request('https://intake.example.test/health/ready'));
  expect(first.status).toBe(503);
  expect(await first.json()).toEqual({ status: 'not-ready', role: 'intake', reason: 'redis_unreachable' });
  expect(asked).toBe(0);
  fault = undefined;
  const second = await handler(new Request('https://intake.example.test/health/ready'));
  expect(await second.json()).toEqual({ status: 'ready', role: 'intake' });
  expect((await handler(new Request('https://intake.example.test/_evumi/ready'))).status).toBe(200);
  expect(lines).toHaveLength(2);
  expect(lines[1]).toMatch(/^Readiness recovered: role=intake after 1 failed checks in \d+ ms$/);
});

/** A TCP relay in front of the isolated Redis: adds latency per request, or stops delivering. */
async function relay() {
  const target = new URL(url!);
  let mode: 'pass' | 'delay' | 'hang' = 'pass';
  const held: (() => void)[] = [];
  const sockets = new Set<Socket>();
  const server = createServer(client => {
    const upstream = connect(Number(target.port), target.hostname);
    sockets.add(client); sockets.add(upstream);
    client.on('data', data => {
      const send = () => { if (!upstream.destroyed) upstream.write(data); };
      if (mode === 'pass') send(); else if (mode === 'delay') setTimeout(send, 600); else held.push(send);
    });
    upstream.on('data', data => { if (!client.destroyed) client.write(data); });
    const end = () => { client.destroy(); upstream.destroy(); sockets.delete(client); sockets.delete(upstream); };
    for (const socket of [client, upstream]) { socket.on('close', end); socket.on('error', end); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const control = {
    url: `redis://127.0.0.1:${port}${target.pathname}`, port,
    set(next: typeof mode) { mode = next; if (next === 'pass') for (const send of held.splice(0)) send(); },
    /** Refuses new connections and drops the open ones. */
    async stop() { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); },
  };
  cleanup.push(() => control.stop());
  return control;
}
function teams(target: string, extra: Record<string, unknown> = {}) {
  const namespace = `evumi-ready-test-${crypto.randomUUID()}`;
  const options = { namespace, legacyName: `${namespace}-legacy`, ...extra };
  const queue = new IngestQueue(target, options);
  cleanup.push(async () => {
    await queue.close().catch(() => {});
    const connection = redis(url!, true);
    const names = await connection.zrange(`${namespace}:queues`, 0, -1);
    // Only this test's own uniquely named queues; the instance is never flushed.
    for (const name of [...names, options.legacyName, ...(typeof extra.name === 'string' ? [extra.name] : [])]) {
      const keys = await connection.keys(`bull:${name}:*`);
      if (keys.length) await connection.del(...keys);
    }
    await connection.del(`${namespace}:queues`, `${namespace}:partitions`);
    await connection.quit();
  });
  return { queue, namespace };
}
const event = (teamId: string, sequence = 1) => ({ id: crypto.randomUUID(), teamId, siteId: 'site', sequence: String(sequence) }) as Receipt;
const timed = async <T>(run: () => Promise<T>) => { const started = performance.now(); const value = await run(); return { value, ms: performance.now() - started }; };

integration('readiness costs one Redis round trip and answers 200 within its deadline at 600 ms latency', async () => {
  const proxy = await relay(), { queue } = teams(proxy.url);
  for (const team of ['one', 'two', 'three']) await queue.enqueue([event(team)]);
  await queue.health();
  const { lines, log } = capture(), ready = app(queue, { log });
  expect((await ready()).status).toBe(200);
  proxy.set('delay');
  // What readiness ran before: the legacy ledger, then every team queue, one request after another.
  const statistics = await timed(() => queue.status());
  expect(statistics.value).toMatchObject({ queues: 3, pending: 3 });
  expect(statistics.ms).toBeGreaterThanOrEqual(1750);
  const probe = await ready();
  expect(probe).toMatchObject({ status: 200, body: { status: 'ready' } });
  expect(probe.ms).toBeGreaterThanOrEqual(550);
  expect(probe.ms).toBeLessThan(1150);
  expect(lines).toEqual([]);
  proxy.set('pass');
  await Bun.sleep(650);
}, 20000);

integration('an unreachable Redis is 503 redis_unreachable, at start and after a dropped connection', async () => {
  const proxy = await relay(), { queue } = teams(proxy.url);
  const { lines, log } = capture(), ready = app(queue, { log });
  expect((await ready()).status).toBe(200);
  await proxy.stop();
  for (let probe = 0; probe < 3; probe++) {
    const result = await ready();
    expect(result).toMatchObject({ status: 503, body: { status: 'not-ready', reason: 'redis_unreachable' } });
    expect(result.ms).toBeLessThan(1500);
  }
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/^Readiness failed \(repeats are not logged\): role=app reason=redis_unreachable ms=\d+$/);
  expect(lines[0]).not.toMatch(new RegExp(`127\\.0\\.0\\.1|localhost|redis:|:${proxy.port}|ECONN`));
  // Never connected at all.
  const never = new IngestQueue(proxy.url, { namespace: `evumi-ready-test-${crypto.randomUUID()}` });
  cleanup.push(() => never.close().catch(() => {}));
  const cold = capture();
  expect(await app(never, { log: cold.log })()).toMatchObject({ status: 503, body: { reason: 'redis_unreachable' } });
  expect(cold.lines.join('\n')).not.toMatch(new RegExp(`127\\.0\\.0\\.1|redis:|${proxy.port}`));
}, 20000);

integration('a Redis that stops answering is 503 redis_timeout at the deadline', async () => {
  const proxy = await relay(), { queue } = teams(proxy.url);
  const { lines, log } = capture(), ready = app(queue, { log });
  expect((await ready()).status).toBe(200);
  proxy.set('hang');
  for (let probe = 0; probe < 2; probe++) {
    const result = await ready();
    expect(result).toMatchObject({ status: 503, body: { status: 'not-ready', reason: 'redis_timeout' } });
    expect(result.ms).toBeGreaterThanOrEqual(1450);
    expect(result.ms).toBeLessThan(1900);
  }
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/^Readiness failed \(repeats are not logged\): role=app reason=redis_timeout ms=1\d{3}$/);
  proxy.set('pass');
  await Bun.sleep(50);
  expect((await ready()).status).toBe(200);
  expect(lines[1]).toMatch(/^Readiness recovered: role=app after 2 failed checks in \d+ ms$/);
}, 20000);

integration('a single named queue that is paused, failed or missing its head is 503 queue_requires_recovery', async () => {
  const name = `evumi-ready-test-${crypto.randomUUID()}`, { queue } = teams(url!, { name });
  const { lines, log } = capture(), ready = app(queue, { log });
  const connection = redis(url!, true);
  cleanup.push(() => connection.quit());
  // The verdict of the full inspection, which readiness used to run.
  const inspected = async () => { const s = await queue.status(); return !(s.paused || s.failed || s.headState === 'missing'); };
  const agree = async (healthy: boolean) => {
    expect(await inspected()).toBe(healthy);
    expect(await ready()).toMatchObject(healthy ? { status: 200 } : { status: 503, body: { status: 'not-ready', reason: 'queue_requires_recovery' } });
  };
  await agree(true);
  await queue.enqueue([event('team')]);
  // A waiting head with its job data is healthy.
  await agree(true);
  await queue.queue.pause();
  await agree(false);
  await expect(queue.health()).rejects.toThrow('Ingestion requires recovery');
  await queue.queue.resume();
  await agree(true);
  await connection.zadd(queue.queue.toKey('failed'), 1, 'failed-batch');
  await agree(false);
  await connection.del(queue.queue.toKey('failed'));
  await agree(true);
  const head = (await connection.lindex(queue.queue.toKey('ingest-order'), 0))!;
  const data = (await connection.hget(queue.queue.toKey(head), 'data'))!;
  await connection.hset(queue.queue.toKey(head), 'data', '{}');
  await agree(false);
  await connection.hdel(queue.queue.toKey(head), 'data');
  await agree(false);
  await connection.hset(queue.queue.toKey(head), 'data', data);
  await agree(true);
  await connection.lpush(queue.queue.toKey('ingest-order'), 'ghost-batch');
  await agree(false);
  await connection.lpop(queue.queue.toKey('ingest-order'));
  await agree(true);
  expect(lines.filter(line => line.includes('reason=queue_requires_recovery'))).toHaveLength(4);
  expect(lines.filter(line => line.startsWith('Readiness recovered'))).toHaveLength(4);
}, 20000);

integration('a failed or paused team queue is counted by status but does not fail readiness', async () => {
  const { queue, namespace } = teams(url!);
  await queue.enqueue([event('broken')]);
  await queue.enqueue([event('healthy')]);
  const connection = redis(url!, true);
  cleanup.push(() => connection.quit());
  const [broken, healthy] = await connection.zrange(`${namespace}:queues`, 0, -1);
  await connection.zadd(`bull:${broken}:failed`, 1, 'failed-batch');
  await connection.hset(`bull:${healthy}:meta`, 'paused', '1');
  expect(await queue.status()).toMatchObject({ queues: 2, blockedQueues: 2, paused: true, failed: 1, pending: 2 });
  const { lines, log } = capture();
  expect(await app(queue, { log })()).toMatchObject({ status: 200, body: { status: 'ready' } });
  await expect(queue.health()).resolves.toBeUndefined();
  expect(lines).toEqual([]);
  await connection.del(`bull:${broken}:failed`);
  await connection.hdel(`bull:${healthy}:meta`, 'paused');
}, 20000);
