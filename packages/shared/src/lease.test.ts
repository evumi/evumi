import { afterEach, expect, setDefaultTimeout, test } from 'bun:test';
import { RedisClient } from 'bun';
import { GenerationBehind, serveWithLease, RedisLease, type LeaseRedis, type LeaseServeOptions } from './lease';

// Point this at a dedicated disposable Redis instance. Never flush a shared database.
const url = process.env.EVUMI_QUEUE_TEST_REDIS;
if (url && !/^redis:\/\/(127\.0\.0\.1|localhost):\d+\/\d+$/.test(url)) throw new Error('Local isolated Redis URL required');
const integration = test.skipIf(!url);
// Takeovers wait out the fence window, which is several seconds at the minimum TTL.
setDefaultTimeout(20_000);
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

/** A client whose calls can be cut, as if the instance lost its network or froze. */
function client() {
  const redis = new RedisClient(url!);
  cleanup.push(() => redis.close());
  // broken: calls fail at once; hung: calls never settle (a half-open connection).
  const control = { broken: false, hung: false };
  const lease: LeaseRedis = {
    eval: (script, keys, ...args) => control.hung
      ? new Promise(() => {})
      : control.broken
      ? Promise.reject(new Error('partitioned'))
      : redis.send('EVAL', [script, String(keys), ...args.map(String)]),
  };
  return { lease, control };
}
function fixture() {
  const name = `test-${crypto.randomUUID().slice(0, 8)}`;
  let holders = 0, maximum = 0;
  const generations: number[] = [];
  let failOpen: unknown;
  let closeMs = 0;
  let beforeOpen: Promise<void> | undefined;
  const peers: (string | undefined)[] = [];
  function start(overrides: Partial<LeaseServeOptions> = {}) {
    const { lease, control } = client();
    const fenced = { at: 0 };
    const d = serveWithLease({ redis: lease, name, port: 0, hostname: '127.0.0.1', advertiseHost: '127.0.0.1', ttlMs: 3000,
      secret: 'isolated-fixture-secret-at-least-32-characters', compatibility: 'test-v1', onFenced: () => { fenced.at = Date.now(); }, ...overrides,
    }, () => {
      let open = false;
      return {
        prepare(generation) { generations.push(generation); },
        async open() {
          if (beforeOpen) await beforeOpen;
          if (failOpen) { const e = failOpen; failOpen = undefined; throw e; }
          open = true; maximum = Math.max(maximum, ++holders);
        },
        fetch: async (request, peer) => { peers.push(peer); return Response.json({ holder: true, body: request.method === 'POST' ? await request.text() : null }); },
        async close() { if (open) { await Bun.sleep(closeMs); open = false; holders--; } },
      };
    });
    cleanup.push(() => d.close().catch(() => d.server.stop(true)));
    return { d, control, fenced, base: `http://127.0.0.1:${d.server.port}` };
  }
  return { name, start, generations, peers, maximum: () => maximum, failNextOpen: (e: unknown) => { failOpen = e; }, slowClose: (ms: number) => { closeMs = ms; }, blockOpen: (promise?: Promise<void>) => { beforeOpen = promise; } };
}
async function until(predicate: () => boolean | Promise<boolean>, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!(await predicate())) { if (Date.now() > deadline) throw new Error('timed out'); await Bun.sleep(25); }
}

integration('one instance holds the lease and the other forwards to it', async () => {
  const f = fixture();
  const a = f.start();
  await until(() => !!a.d.holding());
  const b = f.start();
  await until(async () => (await fetch(`${b.base}/_evumi/ready`)).ok);
  const response = await fetch(`${b.base}/write`, { method: 'POST', body: 'x' });
  expect(await response.json()).toEqual({ holder: true, body: 'x' });
  expect(b.d.holding()).toBeUndefined();
  expect(f.maximum()).toBe(1);
});

integration('the holder sees the client-facing peer of a relayed request, which a client cannot forge', async () => {
  const f = fixture();
  const a = f.start();
  await until(() => !!a.d.holding());
  const b = f.start();
  await until(async () => (await fetch(`${b.base}/_evumi/ready`)).ok);
  const secret = 'isolated-fixture-secret-at-least-32-characters';
  const peerOf = async (base: string, headers: Record<string, string>) => {
    expect((await fetch(`${base}/read`, { headers })).status).toBe(200);
    return f.peers.at(-1);
  };
  // b relays the address it saw, not a client's claim (all connections here come from loopback).
  expect(await peerOf(b.base, { 'x-evumi-handoff-peer': '10.0.0.1' })).toBe('127.0.0.1');
  expect(await peerOf(b.base, { 'x-evumi-handoff-auth': secret.replace('isolated', 'forged-xx'), 'x-evumi-handoff-peer': '10.0.0.1' })).toBe('127.0.0.1');
  expect(await peerOf(a.base, { 'x-evumi-handoff-peer': '10.0.0.1' })).toBe('127.0.0.1');
  // An authenticated relay keeps the original peer across hops; an unknown one never becomes the sibling's.
  expect(await peerOf(b.base, { 'x-evumi-handoff-auth': secret, 'x-evumi-handoff-peer': '198.51.100.1', 'x-evumi-handoff-hop': '1' })).toBe('198.51.100.1');
  expect(await peerOf(a.base, { 'x-evumi-handoff-auth': secret, 'x-evumi-handoff-peer': '198.51.100.2', 'x-evumi-handoff-hop': '1' })).toBe('198.51.100.2');
  expect(await peerOf(a.base, { 'x-evumi-handoff-auth': secret, 'x-evumi-handoff-peer': '', 'x-evumi-handoff-hop': '1' })).toBeUndefined();
  expect(await peerOf(b.base, { 'x-evumi-handoff-auth': secret, 'x-evumi-handoff-peer': '', 'x-evumi-handoff-hop': '1' })).toBeUndefined();
});

integration('a partitioned holder fences itself before another instance takes over', async () => {
  const f = fixture();
  const a = f.start();
  await until(() => !!a.d.holding());
  const b = f.start();
  await until(async () => (await fetch(`${b.base}/_evumi/ready`)).ok);
  a.control.broken = true;
  await until(() => !!b.d.holding(), 15_000);
  // The old holder stopped before the new one opened: never two writers.
  expect(a.fenced.at).toBeGreaterThan(0);
  expect(f.maximum()).toBe(1);
  expect(f.generations).toEqual([f.generations[0]!, f.generations[0]! + 1]);
  expect((await fetch(`${a.base}/write`)).status).toBe(503);
});

integration('a graceful stop releases the lease without waiting for expiry', async () => {
  const f = fixture();
  const a = f.start();
  await until(() => !!a.d.holding());
  const b = f.start();
  await until(async () => (await fetch(`${b.base}/_evumi/ready`)).ok);
  const stopped = Date.now();
  await a.d.close();
  await until(() => !!b.d.holding());
  expect(Date.now() - stopped).toBeLessThan(2500);
  expect(f.maximum()).toBe(1);
});

integration('local routes are answered without a holder', async () => {
  const f = fixture();
  // Hold the lease elsewhere and never answer, so only the local route can succeed.
  const { lease } = client();
  await new RedisLease(lease, f.name, 60_000).acquire({ id: 'elsewhere', url: 'http://127.0.0.1:9/', compatibility: 'test-v1' });
  cleanup.push(() => lease.eval(`return redis.call('DEL', KEYS[1])`, 1, `evumi:lease:${f.name}`));
  const a = f.start({ local: { matches: r => new URL(r.url).pathname === '/api/event', fetch: () => new Response('local', { status: 202 }), ready: async () => true } });
  const response = await fetch(`${a.base}/api/event`, { method: 'POST', body: '{}' });
  expect(response.status).toBe(202);
  expect(await response.text()).toBe('local');
});

integration('the lease record never exposes the holder token', async () => {
  const { lease } = client();
  const l = new RedisLease(lease, `test-${crypto.randomUUID().slice(0, 8)}`, 3000);
  const result = await l.acquire({ id: 'a', url: 'http://127.0.0.1:1/', compatibility: 'v' });
  expect(result.acquired).toBe(true);
  expect(Object.keys(result.holder!)).not.toContain('token');
  expect(await new RedisLease(lease, 'other', 3000).renew()).toBe(false);
  await l.release();
});

integration('a holder whose Redis calls hang fences itself before its lease expires', async () => {
  const f = fixture();
  const a = f.start();
  await until(() => !!a.d.holding());
  const b = f.start();
  a.control.hung = true;
  const cut = Date.now();
  await until(() => a.fenced.at > 0, 5000);
  // Fenced within half the TTL plus one tick, and before b can acquire (the lease lasts the full TTL).
  expect(a.fenced.at - cut).toBeLessThan(3000);
  await until(() => !!b.d.holding(), 10_000);
  expect(f.maximum()).toBe(1);
});

integration('a counter behind the durable state skips ahead instead of retrying', async () => {
  const f = fixture();
  f.failNextOpen(new GenerationBehind(40));
  const a = f.start();
  await until(() => !!a.d.holding() && f.generations.length >= 2, 10_000);
  expect(f.generations.at(-1)!).toBeGreaterThan(40);
});

integration('a stopping holder keeps its lease while it closes for longer than the TTL', async () => {
  const f = fixture();
  const a = f.start();
  await until(() => !!a.d.holding());
  const b = f.start();
  await until(async () => (await fetch(`${b.base}/_evumi/ready`)).ok);
  f.slowClose(7000);
  const closing = a.d.close();
  await Bun.sleep(6000);
  // Twice the TTL into the drain, the next instance still waits.
  expect(b.d.holding()).toBeUndefined();
  await closing;
  // A planned release needs no fence wait.
  const released = Date.now();
  await until(() => !!b.d.holding(), 5000);
  expect(Date.now() - released).toBeLessThan(2500);
  expect(f.maximum()).toBe(1);
});

integration('after Redis loses a lease and counter, an initial admission cannot bypass fencing', async () => {
  const f = fixture();
  let initialClaimed = false;
  const initialAdmission = async () => {
    if (initialClaimed) return false;
    initialClaimed = true; return true;
  };
  const a = f.start({ initialAdmission });
  await until(() => !!a.d.holding());
  const b = f.start({ initialAdmission });
  await until(async () => (await fetch(`${b.base}/_evumi/ready`)).ok);
  // As after a Redis failover that lost the record while the holder cannot reach the new primary:
  // without a wait the next holder would open while the old one still writes.
  a.control.hung = true;
  const redis = new RedisClient(url!);
  cleanup.push(() => redis.close());
  await redis.send('DEL', [`evumi:lease:${f.name}`, `evumi:lease:${f.name}:generation`]);
  await until(() => !!b.d.holding(), 15_000);
  expect(a.fenced.at).toBeGreaterThan(0);
  expect(f.maximum()).toBe(1);
  expect(f.generations).toEqual([1, 1]);
});

integration('a staged storage target cannot acquire or open before its source grants admission', async () => {
  const f = fixture();
  let admitted = false;
  const target = f.start({ canAcquire: async () => admitted });
  await Bun.sleep(800);
  expect(target.d.holding()).toBeUndefined();
  expect(f.generations).toEqual([]);
  const identity = await fetch(`${target.base}/_evumi/owner`, { headers: { 'x-evumi-handoff-auth': 'test-secret-'.repeat(4) } });
  // The ordinary endpoint still requires the deployment's internal credential.
  expect(identity.status).toBe(404);
  admitted = true;
  await until(() => !!target.d.holding());
  expect(f.maximum()).toBe(1);
});


integration('a forwarding target confirms its holder opened before advertising cutover readiness', async () => {
  const f = fixture(), secret = 'owner-confirmation-'.repeat(3);
  let release!: () => void;
  f.blockOpen(new Promise<void>(resolve => { release = resolve; }));
  const a = f.start({ secret, initialAdmission: async () => true });
  await until(() => f.generations.length === 1);
  const b = f.start({ secret });
  try {
    await until(async () => (await fetch(`${b.base}/_evumi/ready`)).ok);
    const metadata = () => fetch(`${b.base}/_evumi/owner`, { headers: { 'x-evumi-handoff-auth': secret } }).then(r => r.json());
    expect((await metadata()).ready).toBe(false);
    f.blockOpen(); release();
    await until(() => !!a.d.holding());
    expect((await metadata()).ready).toBe(true);
  } finally { f.blockOpen(); release(); }
});

test('serveWithLease validates idleTimeout bounds before binding a listener', () => {
  const noopRedis: LeaseRedis = { eval: async () => null };
  for (const bad of [0, 256, -1]) {
    expect(() => serveWithLease({
      redis: noopRedis, name: 'test-idle', port: 0, hostname: '127.0.0.1', advertiseHost: '127.0.0.1',
      secret: 'isolated-fixture-secret-at-least-32-characters', compatibility: 'test-v1', idleTimeout: bad,
    }, () => ({ async open() {}, fetch: () => new Response('ok'), async close() {} }))).toThrow('idleTimeout');
  }
});
