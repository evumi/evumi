import { test, expect, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveWithHandoff, type HandoffOptions } from './handoff';
import { OwnershipFile, privateIPv4 } from './ownership';
import { controlSource, namesSource } from './candidate-peer';
import { RuntimeCleanupError } from './runtime-cleanup';

const deployments: ReturnType<typeof serveWithHandoff>[] = [];
const directories: string[] = [];
afterEach(async () => {
  for (const d of deployments.splice(0)) { try { await d.close(); } catch { d.server.stop(true); } }
  for (const d of directories.splice(0)) rmSync(d, { recursive: true, force: true });
});
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'evumi-handoff-')); directories.push(directory);
  let owners = 0, maximum = 0;
  function start(version: string, fail = false, overrides: Partial<HandoffOptions> = {}) {
    const d = serveWithHandoff({ directory, port: 0, hostname: '127.0.0.1', advertiseHost: '127.0.0.1',
      secret: 'isolated-fixture-secret-at-least-32-characters', compatibility: 'test-v1', bootstrap: true, log: () => {}, ...overrides,
    }, () => {
      let db: Database | undefined;
      return {
        async open() {
          db = new Database(join(directory, 'control.sqlite'));
          db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY)');
          maximum = Math.max(maximum, ++owners);
          await Bun.sleep(30);
          if (fail) throw new Error('injected startup error');
        },
        async fetch(request: Request) {
          if (new URL(request.url).pathname === '/slow') await Bun.sleep(150);
          if (request.method === 'POST') db!.query('INSERT INTO receipts VALUES (?)').run(await request.text());
          return Response.json({ version, count: db!.query('SELECT count(*) AS n FROM receipts').get(), cookie: request.headers.get('cookie') });
        },
        async close() { if (db) { db.close(); db = undefined; owners--; } },
      };
    });
    deployments.push(d); return d;
  }
  return { start, directory, maxOwners: () => maximum };
}
test('continuous writes, reads and sessions survive owner handoff without replay or dual writers', async () => {
  const f = fixture(), a = f.start('old'); await a.ready;
  const work = (async () => {
    for (let i = 0; i < 120; i++) {
      const response = await fetch(a.owner.url, { method: 'POST', body: String(i), headers: { cookie: 'session=retained' } });
      expect(response.status).toBe(200);
      const body = await response.json(); expect(body.cookie).toBe('session=retained');
      expect(body.count.n).toBe(i + 1);
      await Bun.sleep(1);
    }
  })();
  await Bun.sleep(25); const b = f.start('new'); await b.ready; await work;
  const final = await (await fetch(b.owner.url)).json();
  expect(final).toMatchObject({ version: 'new', count: { n: 120 } });
  expect((await fetch(a.owner.url + '_evumi/ready')).status).toBe(200);
  expect(f.maxOwners()).toBe(1);
});
test('a handoff logs how long draining, closing and opening took, and nothing else', async () => {
  const lines: string[] = [];
  const f = fixture(), a = f.start('old', false, { log: line => lines.push('a ' + line) }); await a.ready;
  const pending = fetch(a.owner.url + 'slow').then(r => r.json());
  await Bun.sleep(20);
  const b = f.start('new', false, { log: line => lines.push('b ' + line) }); await b.ready; await pending;
  expect(lines[0]).toMatch(/^a Evumi handoff took ownership generation=\d+ openMs=\d+$/);
  const released = lines.find(line => line.startsWith('a Evumi handoff released ownership'))!;
  const [, drainMs, closeMs] = released.match(/generation=\d+ drainMs=(\d+) closeMs=(\d+)$/)!;
  // The slow request finishes on the old owner first; that wait is the drain.
  expect(Number(drainMs)).toBeGreaterThanOrEqual(80); expect(Number(closeMs)).toBeLessThan(1000);
  const taken = lines.find(line => line.startsWith('b Evumi handoff took ownership'))!;
  expect(Number(taken.match(/openMs=(\d+)$/)![1])).toBeGreaterThanOrEqual(25);
  expect(lines.indexOf(released)).toBeLessThan(lines.indexOf(taken));
  expect(lines.join('\n')).not.toContain('127.0.0.1');
  expect(lines.join('\n')).not.toContain('isolated-fixture-secret');
  // A logger that throws never changes the outcome.
  const c = f.start('newer', false, { log: () => { throw new Error('log sink down'); } }); await c.ready;
  expect((await (await fetch(c.owner.url)).json()).version).toBe('newer');
});
test('a partially opened failed candidate closes before the old owner resumes', async () => {
  const f = fixture(), a = f.start('old'); await a.ready;
  const b = f.start('bad', true); await expect(b.ready).rejects.toThrow('Candidate activation failed');
  const response = await fetch(a.owner.url, { method: 'POST', body: 'one' });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ version: 'old', count: { n: 1 } });
  expect(f.maxOwners()).toBe(1);
});
test('long requests finish on old version before ownership is released', async () => {
  const f = fixture(), a = f.start('old'); await a.ready;
  const pending = fetch(a.owner.url + 'slow').then(r => r.json());
  await Bun.sleep(20); const b = f.start('new');
  expect((await pending).version).toBe('old'); await b.ready;
  expect((await (await fetch(a.owner.url)).json()).version).toBe('new');
  expect(f.maxOwners()).toBe(1);
});
test('HEAD responses do not retain an in-flight request after the response has completed', async () => {
  const f = fixture(), a = f.start('old', false, { drainTimeoutMs: 100 }); await a.ready;
  for (let i = 0; i < 3; i++) {
    const response = await fetch(a.owner.url, { method: 'HEAD' });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
  }
  const b = f.start('new'); await b.ready;
  expect((await (await fetch(a.owner.url)).json()).version).toBe('new');
  expect(f.maxOwners()).toBe(1);
});
test('drain timeout keeps old owner serving and rejects deployment', async () => {
  const f = fixture(), a = f.start('old', false, { drainTimeoutMs: 20 }); await a.ready;
  const pending = fetch(a.owner.url + 'slow').then(r => r.json());
  await Bun.sleep(10); const b = f.start('new'); await expect(b.ready).rejects.toThrow('refused handoff');
  expect((await pending).version).toBe('old');
  expect((await (await fetch(a.owner.url)).json()).version).toBe('old');
  expect(f.maxOwners()).toBe(1);
});
test('incompatible versions and unauthenticated control cannot move ownership', async () => {
  const f = fixture(), a = f.start('old'); await a.ready;
  const denied = await fetch(a.owner.url + '_evumi/handoff', { method: 'POST', body: '{}' });
  expect(denied.status).toBe(404);
  const b = f.start('bad', false, { compatibility: 'different' });
  await expect(b.ready).rejects.toThrow('not ready or compatible');
  expect((await (await fetch(a.owner.url)).json()).version).toBe('old');
});
test('a stranded opening owner is not stolen based on elapsed time', async () => {
  const f = fixture(), lease = new OwnershipFile(f.directory);
  const owner = { id: 'stranded', url: 'http://127.0.0.1:1/', compatibility: 'test-v1' };
  const state = lease.change(null, { phase: 'opening', owner });
  const b = f.start('new', false, { handoffTimeoutMs: 60 }); await expect(b.ready).rejects.toThrow('not ready or compatible');
  expect(lease.read()).toEqual(state); expect(f.maxOwners()).toBe(0);
});

test('a throwing runtime factory rejects readiness and restores the previous owner', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'evumi-factory-')); directories.push(directory);
  const options = { directory, port: 0, hostname: '127.0.0.1', advertiseHost: '127.0.0.1',
    secret: 'test-only-handoff-secret-'.repeat(2), compatibility: 'test-v1', bootstrap: true };
  const old = serveWithHandoff(options, () => ({ async open() {}, fetch: () => new Response('old'), async close() {} }));
  deployments.push(old); await old.ready;
  const candidate = serveWithHandoff(options, () => { throw new Error('factory failed'); });
  deployments.push(candidate);
  await expect(candidate.ready).rejects.toThrow('Candidate activation failed');
  expect(await (await fetch(old.owner.url)).text()).toBe('old');
});

test('waiting requests are bounded during handoff and released after activation', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'evumi-capacity-')); directories.push(directory);
  const options = { directory, port: 0, hostname: '127.0.0.1', advertiseHost: '127.0.0.1',
    secret: 'test-only-handoff-secret-'.repeat(2), compatibility: 'test-v1', bootstrap: true, maxWaitingRequests: 1 };
  let release!: () => void, began!: () => void;
  const barrier = new Promise<void>(r => { release = r; });
  const draining = new Promise<void>(r => { began = r; });
  const old = serveWithHandoff(options, () => ({ async open() {}, fetch: () => new Response('old'), async close() { began(); await barrier; } }));
  deployments.push(old); await old.ready;
  const candidate = serveWithHandoff(options, () => ({ async open() {}, fetch: () => new Response('new'), async close() {} }));
  deployments.push(candidate); await draining;
  const pending = fetch(old.owner.url);
  try {
    await Bun.sleep(30);
    expect((await fetch(old.owner.url)).status).toBe(503);
  } finally { release(); }
  await candidate.ready;
  expect(await (await pending).text()).toBe('new');
  expect(await (await fetch(old.owner.url)).text()).toBe('new');
});

test('streamed control bodies are bounded without trusting Content-Length', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'evumi-control-')); directories.push(directory);
  const secret = 'test-only-handoff-secret-'.repeat(2);
  const old = serveWithHandoff({ directory, port: 0, hostname: '127.0.0.1', advertiseHost: '127.0.0.1',
    secret, compatibility: 'test-v1', bootstrap: true }, () => ({ async open() {}, fetch: () => new Response('old'), async close() {} }));
  deployments.push(old); await old.ready;
  const response = await fetch(old.owner.url + '_evumi/handoff', { method: 'POST', headers: { 'x-evumi-handoff-auth': secret },
    body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(4097)); c.close(); } }) });
  expect(response.status).toBe(413);
  expect(await response.text()).toBe('Too large');
  const subsequent = await fetch(old.owner.url);
  expect(subsequent.status).toBe(200);
  expect(await subsequent.text()).toBe('old');
});

test('cancelling an activated candidate returns ownership to the still-routed old version', async () => {
  const f = fixture(), a = f.start('old'); await a.ready;
  const b = f.start('candidate'); await b.ready;
  const work = (async () => {
    for (let n = 0; n < 40; n++) {
      const response = await fetch(a.owner.url, { method: 'POST', body: 'cancel-'+n, headers: { cookie: 'session=retained' } });
      expect(response.status).toBe(200);
      expect((await response.json()).cookie).toBe('session=retained');
      await Bun.sleep(2);
    }
  })();
  await Bun.sleep(10); await b.close(); await work;
  expect(await (await fetch(a.owner.url)).json()).toMatchObject({ version: 'old', count: { n: 40 } });
  expect(f.maxOwners()).toBe(1);
});

test('stopping after the previous version has retired leaves a reusable vacant record', async () => {
  const f = fixture(), a = f.start('old'); await a.ready;
  const b = f.start('new'); await b.ready;
  await a.close(); await b.close();
  expect(new OwnershipFile(f.directory).read()?.phase).toBe('vacant');
  const c = f.start('restart', false, { bootstrap: false }); await c.ready;
  expect((await (await fetch(c.owner.url)).json()).version).toBe('restart');
  expect(f.maxOwners()).toBe(1);
});

test('an unrelated server at a retired owner address cannot receive rollback ownership', async () => {
  const f = fixture(), a = f.start('old'); await a.ready;
  const b = f.start('new'); await b.ready;
  const port = a.server.port!;
  await a.close();
  const unrelated = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => Response.json({ id: 'different-process', compatibility: 'test-v1' }) });
  try {
    await b.close();
    expect(new OwnershipFile(f.directory).read()?.phase).toBe('vacant');
  } finally { await unrelated.stop(true); }
});

test('unconfirmed constructor cleanup never reopens the previous database writer', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'evumi-fencing-')); directories.push(directory);
  const options = { directory, port: 0, hostname: '127.0.0.1', advertiseHost: '127.0.0.1',
    secret: 'test-only-handoff-secret-'.repeat(2), compatibility: 'test-v1', bootstrap: true, requestTimeoutMs: 40 };
  let opens = 0;
  const old = serveWithHandoff(options, () => ({ async open() { opens++; }, fetch: () => new Response('old'), async close() {} }));
  deployments.push(old); await old.ready;
  const candidate = serveWithHandoff(options, () => ({ async open() { throw new RuntimeCleanupError(); }, fetch: () => new Response('never'), async close() {} }));
  deployments.push(candidate);
  await expect(candidate.ready).rejects.toThrow('operator fencing required');
  expect((await fetch(old.owner.url)).status).toBe(503);
  expect((await fetch(old.owner.url + '_evumi/ready')).status).toBe(503);
  expect((await fetch(candidate.owner.url + '_evumi/ready')).status).toBe(503);
  expect(opens).toBe(1);
  expect(new OwnershipFile(directory).read()?.phase).toBe('fenced');
  expect(new OwnershipFile(directory).read()?.owner?.id).toBe(candidate.owner.id);
});

test('an owner close failure fences both versions instead of reporting a healthy forwarder', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'evumi-close-fencing-')); directories.push(directory);
  const options = { directory, port: 0, hostname: '127.0.0.1', advertiseHost: '127.0.0.1',
    secret: 'test-only-handoff-secret-'.repeat(2), compatibility: 'test-v1', bootstrap: true };
  const old = serveWithHandoff(options, () => ({ async open() {}, fetch: () => new Response('old'), async close() { throw new Error('unconfirmed close'); } }));
  deployments.push(old); await old.ready;
  let candidateOpens = 0;
  const candidate = serveWithHandoff(options, () => ({ async open() { candidateOpens++; }, fetch: () => new Response('new'), async close() {} }));
  deployments.push(candidate);
  await expect(candidate.ready).rejects.toThrow('refused handoff');
  expect(candidateOpens).toBe(0);
  expect(new OwnershipFile(directory).read()?.phase).toBe('fenced');
  for (const instance of [old, candidate]) {
    expect((await fetch(instance.owner.url + '_evumi/ready')).status).toBe(503);
    expect((await fetch(instance.owner.url)).status).toBe(503);
  }
});

test('concurrent candidates each complete admission while requests keep a single writer', async () => {
  const f = fixture(), old = f.start('old'); await old.ready;
  const work = (async () => {
    for (let n = 0; n < 80; n++) {
      const response = await fetch(old.owner.url, { method: 'POST', body: 'concurrent-'+n });
      expect(response.status).toBe(200);
      expect((await response.json()).count.n).toBe(n + 1);
      await Bun.sleep(1);
    }
  })();
  const first = f.start('new-a'), second = f.start('new-b');
  const results = await Promise.allSettled([first.ready, second.ready]);
  await work;
  expect(results.map(result => result.status)).toEqual(['fulfilled', 'fulfilled']);
  for (const instance of [first, second]) {
    expect((await fetch(instance.owner.url + '_evumi/ready')).status).toBe(200);
    expect((await (await fetch(instance.owner.url)).json()).count.n).toBe(80);
  }
  expect(f.maxOwners()).toBe(1);
});

test('concurrent offline bootstrap admits both instances without stealing an opening writer', async () => {
  const f = fixture(), first = f.start('first'), second = f.start('second');
  const results = await Promise.allSettled([first.ready, second.ready]);
  expect(results.map(result => result.status)).toEqual(['fulfilled', 'fulfilled']);
  expect(f.maxOwners()).toBe(1);
});

test('an unadmitted candidate cannot pass ordinary readiness through the healthy owner', async () => {
  const f = fixture(), old = f.start('old'); await old.ready;
  const bad = f.start('incompatible', false, { compatibility: 'different' });
  await expect(bad.ready).rejects.toThrow();
  for (const path of ['health/ready', '_evumi/ready']) {
    expect((await fetch(bad.owner.url + path)).status).toBe(503);
    expect((await fetch(old.owner.url + path)).status).toBe(200);
  }
});

test('a healthy forwarder becomes unready when its recorded owner is unreachable', async () => {
  const f = fixture(), old = f.start('old'); await old.ready;
  const next = f.start('new'); await next.ready;
  await next.server.stop(true);
  expect((await fetch(old.owner.url + '_evumi/ready')).status).toBe(503);
  expect((await fetch(old.owner.url + 'health/ready')).status).toBe(503);
});


test('cancelling while the source drains settles the accepted handoff before returning ownership', async () => {
  const f = fixture(), old = f.start('old'); await old.ready;
  const pending = fetch(old.owner.url + 'slow').then(r => r.json());
  await Bun.sleep(20);
  const candidate = f.start('candidate');
  const lease = new OwnershipFile(f.directory);
  const deadline = Date.now() + 1000;
  while (lease.read()?.phase !== 'draining' && Date.now() < deadline) await Bun.sleep(1);
  expect(lease.read()?.phase).toBe('draining');
  await Promise.all([candidate.close(), candidate.close()]);
  expect((await pending).version).toBe('old');
  expect(lease.read()).toMatchObject({ phase: 'active', owner: { id: old.owner.id } });
  expect((await fetch(old.owner.url + 'health/ready')).status).toBe(200);
  expect(f.maxOwners()).toBe(1);
});

test('another process at the recorded owner address cannot make a forwarder ready', async () => {
  const f = fixture(), old = f.start('old'); await old.ready;
  const next = f.start('new'); await next.ready;
  const port = next.server.port!;
  await next.server.stop(true);
  const unrelated = Bun.serve({ hostname: '127.0.0.1', port,
    fetch: () => Response.json({ id: 'different-process', compatibility: 'test-v1' }) });
  try {
    expect((await fetch(old.owner.url + '_evumi/ready')).status).toBe(503);
    expect((await fetch(old.owner.url + 'health/ready')).status).toBe(503);
  } finally { await unrelated.stop(true); }
});

test('transfer and both rollbacks complete promptly without fast idle polling', async () => {
  const slow = { idlePollMs: 60_000 }, f = fixture();
  const a = f.start('old', false, slow); await a.ready;
  // Transfer: the candidate's admission loop activates it.
  let started = performance.now();
  const b = f.start('new', false, slow); await b.ready;
  expect(performance.now() - started).toBeLessThan(2000);
  expect((await (await fetch(a.owner.url)).json()).version).toBe('new');
  // Stop rollback: the stopping owner wakes the previous version.
  started = performance.now();
  await b.close();
  expect(performance.now() - started).toBeLessThan(2000);
  expect((await (await fetch(a.owner.url)).json()).version).toBe('old');
  // Activation-failure rollback: the failed candidate wakes the previous version.
  started = performance.now();
  const bad = f.start('bad', true, slow);
  await expect(bad.ready).rejects.toThrow('Candidate activation failed');
  const response = await fetch(a.owner.url, { method: 'POST', body: 'after-rollback' });
  expect(performance.now() - started).toBeLessThan(2000);
  expect(await response.json()).toMatchObject({ version: 'old', count: { n: 1 } });
  expect(f.maxOwners()).toBe(1);
});

test('wake requires the handoff secret and never assigns ownership itself', async () => {
  const f = fixture(), a = f.start('old'); await a.ready;
  expect((await fetch(a.owner.url + '_evumi/wake', { method: 'POST' })).status).toBe(404);
  const before = new OwnershipFile(f.directory).read();
  const woken = await fetch(a.owner.url + '_evumi/wake', { method: 'POST', headers: { 'x-evumi-handoff-auth': 'isolated-fixture-secret-at-least-32-characters' } });
  expect(woken.status).toBe(204);
  expect(new OwnershipFile(f.directory).read()).toEqual(before);
});

for (const stage of ['before-response', 'streaming'] as const) {
  test(`client disconnect ${stage} releases admission only after runtime and body cleanup`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'evumi-aborted-handoff-')); directories.push(directory);
    const options = { directory, port: 0, hostname: '127.0.0.1', advertiseHost: '127.0.0.1',
      secret: 'abort-handoff-test-only'.repeat(2), compatibility: 'abort-test', bootstrap: true,
      drainTimeoutMs: 1500, handoffTimeoutMs: 4000 };
    const entered = Promise.withResolvers<void>(), disconnected = Promise.withResolvers<void>();
    const runtimeDone = Promise.withResolvers<void>(), cleanupStarted = Promise.withResolvers<void>();
    const cleanupDone = Promise.withResolvers<void>();
    let closed = false, cleanups = 0;
    const old = serveWithHandoff(options, () => ({
      async open() {},
      async fetch(request) {
        request.signal.addEventListener('abort', () => disconnected.resolve(), { once: true });
        entered.resolve();
        if (stage === 'before-response') await runtimeDone.promise;
        return new Response(new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode('first chunk')); },
          async cancel() { cleanups++; cleanupStarted.resolve(); await cleanupDone.promise; },
        }));
      },
      async close() { closed = true; },
    }));
    deployments.push(old); await old.ready;
    const controller = new AbortController();
    const pending = fetch(old.owner.url, { signal: controller.signal }).then(async response => {
      if (stage === 'streaming') {
        await response.body!.getReader().read();
        controller.abort();
      }
    }).catch(() => {});
    await entered.promise;
    if (stage === 'before-response') controller.abort();
    await disconnected.promise;
    const next = serveWithHandoff(options, () => ({ async open() {}, fetch: () => new Response('new'), async close() {} }));
    deployments.push(next);
    try {
      await Bun.sleep(40);
      expect(closed).toBe(false);
      runtimeDone.resolve();
      await cleanupStarted.promise;
      await Bun.sleep(40);
      expect(closed).toBe(false);
      cleanupDone.resolve();
      await next.ready;
      expect(cleanups).toBe(1);
      expect(closed).toBe(true);
      expect(await (await fetch(old.owner.url)).text()).toBe('new');
      await pending;
    } finally { runtimeDone.resolve(); cleanupDone.resolve(); }
  }, 6000);
}

// Candidates that advertise a per-instance alias (Berth instance addressing) instead of an address.
const secret = 'isolated-fixture-secret-at-least-32-characters';
const external = Object.values(networkInterfaces()).flat().find(i => i && !i.internal && i.family === 'IPv4' && privateIPv4(i.address))?.address;
function offer(target: string, url: string, headers: Record<string, string> = {}, auth = secret) {
  return fetch(target + '_evumi/handoff', { method: 'POST', headers: { 'x-evumi-handoff-auth': auth, ...headers },
    body: JSON.stringify({ id: 'forged-candidate', url, compatibility: 'test-v1' }) });
}
test('a candidate advertising an alias that resolves to its source address takes over', async () => {
  const asked: string[] = [];
  const f = fixture(), a = f.start('old', false, { resolveHost: async host => { asked.push(host); return ['10.255.0.9', '127.0.0.1']; } }); await a.ready;
  expect((await fetch(a.owner.url, { method: 'POST', body: 'before' })).status).toBe(200);
  const b = f.start('new', false, { advertiseHost: 'localhost' }); await b.ready;
  expect(asked).toEqual(['localhost']);
  expect(new OwnershipFile(f.directory).read()).toMatchObject({ phase: 'active', owner: { id: b.owner.id, url: `http://localhost:${b.server.port}/` } });
  // The old instance forwards by alias from here on.
  expect(await (await fetch(a.owner.url)).json()).toMatchObject({ version: 'new', count: { n: 1 } });
  expect(f.maxOwners()).toBe(1);
});
test('the system resolver is the default for candidate aliases', async () => {
  const f = fixture(), a = f.start('old'); await a.ready;
  const b = f.start('new', false, { advertiseHost: 'localhost' }); await b.ready;
  expect(new OwnershipFile(f.directory).read()).toMatchObject({ phase: 'active', owner: { id: b.owner.id } });
  expect(f.maxOwners()).toBe(1);
});
for (const [name, resolveHost] of [
  ['resolves to another address', async () => ['10.255.0.9']],
  ['does not resolve', async () => { throw new Error('ENOTFOUND'); }],
  ['resolves to nothing', async () => []],
] as const) {
  test(`a candidate whose alias ${name} is refused and the owner keeps serving`, async () => {
    const f = fixture(), a = f.start('old', false, { resolveHost: resolveHost as () => Promise<string[]> }); await a.ready;
    const before = new OwnershipFile(f.directory).read();
    const b = f.start('new', false, { advertiseHost: 'localhost' });
    await expect(b.ready).rejects.toThrow('refused handoff');
    expect((await offer(a.owner.url, `http://localhost:${b.server.port}/`)).status).toBe(400);
    expect(new OwnershipFile(f.directory).read()).toEqual(before);
    expect((await (await fetch(a.owner.url)).json()).version).toBe('old');
    expect(f.maxOwners()).toBe(1);
  });
}
test('a candidate URL naming a third party is refused whatever the request claims', async () => {
  const asked: string[] = [];
  const f = fixture(), a = f.start('old', false, { resolveHost: async host => { asked.push(host); return ['10.255.0.9']; } }); await a.ready;
  const before = new OwnershipFile(f.directory).read();
  // An address is compared directly and never looked up.
  expect((await offer(a.owner.url, 'http://10.255.0.9:8787/')).status).toBe(400);
  expect(asked).toEqual([]);
  expect((await offer(a.owner.url, 'http://other-instance:8787/')).status).toBe(400);
  // Self-reported addresses are not proof of the source.
  for (const header of ['x-evumi-handoff-peer', 'x-forwarded-for', 'x-real-ip'])
    expect((await offer(a.owner.url, 'http://10.255.0.9:8787/', { [header]: '10.255.0.9' })).status).toBe(400);
  expect((await offer(a.owner.url, 'http://8.8.8.8:8787/', { 'x-evumi-gateway-peer': '8.8.8.8' })).status).toBe(400);
  expect((await offer(a.owner.url, 'http://127.0.0.1:1/', {}, secret.replace('isolated', 'mistaken'))).status).toBe(404);
  expect((await fetch(a.owner.url + '_evumi/handoff', { method: 'POST', body: '{}' })).status).toBe(404);
  expect(new OwnershipFile(f.directory).read()).toEqual(before);
  expect((await (await fetch(a.owner.url)).json()).version).toBe('old');
});
test('the gateway peer is honoured from loopback, with an alias as with an address', async () => {
  for (const url of ['http://10.255.0.9:8787/', 'http://candidate-alias:8787/']) {
    const f = fixture(), a = f.start('old', false, { resolveHost: async () => ['10.255.0.9'], candidateAnswers: async () => true }); await a.ready;
    expect((await offer(a.owner.url, url, { 'x-evumi-gateway-peer': '10.255.0.8' })).status).toBe(400);
    const accepted = await offer(a.owner.url, url, { 'x-evumi-gateway-peer': '10.255.0.9' });
    expect(await accepted.text()).toBe('Ownership released');
    expect(new OwnershipFile(f.directory).read()).toMatchObject({ phase: 'opening', owner: { id: 'forged-candidate', url }, previous: { id: a.owner.id } });
    expect(f.maxOwners()).toBe(1);
  }
});
test.skipIf(!external)('a gateway peer header from a non-loopback source is ignored', async () => {
  const f = fixture(), a = f.start('old', false, { hostname: '0.0.0.0', resolveHost: async () => ['10.255.0.9'], candidateAnswers: async () => true }); await a.ready;
  const before = new OwnershipFile(f.directory).read();
  const direct = `http://${external}:${a.server.port}/`;
  for (const url of ['http://10.255.0.9:8787/', 'http://candidate-alias:8787/'])
    expect((await offer(direct, url, { 'x-evumi-gateway-peer': '10.255.0.9' })).status).toBe(400);
  expect(new OwnershipFile(f.directory).read()).toEqual(before);
  // The same connection is accepted for the address it really comes from.
  expect(await (await offer(direct, `http://${external}:8787/`, { 'x-evumi-gateway-peer': '10.255.0.9' })).text()).toBe('Ownership released');
});
test('the source of a control request comes from the connection, or from the local gateway only', () => {
  expect(controlSource('10.0.0.5', '10.9.9.9')).toBe('10.0.0.5');
  expect(controlSource('::ffff:10.0.0.5', '10.9.9.9')).toBe('10.0.0.5');
  expect(controlSource('fd00::5', '10.9.9.9')).toBe('fd00::5');
  expect(controlSource('127.0.0.1', '::ffff:10.9.9.9')).toBe('10.9.9.9');
  expect(controlSource('::1', '10.9.9.9')).toBe('10.9.9.9');
  expect(controlSource('::ffff:127.0.0.1', null)).toBe('127.0.0.1');
  expect(controlSource(undefined, '10.9.9.9')).toBeUndefined();
});
test('an alias names its source only through a private address resolved in time', async () => {
  const to = (...addresses: string[]) => async () => addresses;
  expect(await namesSource('http://app--i7:8787/', '10.0.0.5', to('10.0.0.4', '10.0.0.5'))).toBe(true);
  expect(await namesSource('http://app--i7:8787/', '10.0.0.5', to('::ffff:10.0.0.5'))).toBe(true);
  expect(await namesSource('http://app--i7:8787/', '10.0.0.6', to('10.0.0.4', '10.0.0.5'))).toBe(false);
  expect(await namesSource('http://app--i7:8787/', undefined, to('10.0.0.5'))).toBe(false);
  // Addresses an owner could not advertise directly are not admitted through a name either.
  expect(await namesSource('http://app--i7:8787/', '8.8.8.8', to('8.8.8.8'))).toBe(false);
  expect(await namesSource('http://app--i7:8787/', 'fd00::5', to('fd00::5'))).toBe(false);
  expect(await namesSource('http://app--i7:8787/', '10.0.0.5', (async () => '10.0.0.5') as never)).toBe(false);
  const started = Date.now();
  expect(await namesSource('http://app--i7:8787/', '10.0.0.5', () => new Promise(() => {}), 40)).toBe(false);
  expect(Date.now() - started).toBeLessThan(500);
  expect(await namesSource('http://10.0.0.5:8787/', '10.0.0.5', () => { throw new Error('not consulted'); })).toBe(true);
  expect(await namesSource('http://10.0.0.5:8787/', '10.0.0.6', to('10.0.0.6'))).toBe(false);
});

test('serveWithHandoff validates idleTimeout bounds and preserves gzip forwarding without hop-by-hop headers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'evumi-handoff-idle-'));
  directories.push(dir);
  for (const bad of [0, 256, -1]) {
    expect(() => serveWithHandoff({
      directory: dir, port: 0, hostname: '127.0.0.1', advertiseHost: '127.0.0.1',
      secret: 'isolated-fixture-secret-at-least-32-characters', compatibility: 'test-v1', bootstrap: true,
      idleTimeout: bad, log: () => {},
    }, () => ({ async open() {}, fetch: () => new Response('ok'), async close() {} }))).toThrow('idleTimeout');
  }

  const gz = Bun.gzipSync(Buffer.from('forwarded-gzip-body'));
  let ownerHits = 0;
  const old = serveWithHandoff({
    directory: dir, port: 0, hostname: '127.0.0.1', advertiseHost: '127.0.0.1',
    secret: 'isolated-fixture-secret-at-least-32-characters', compatibility: 'test-v1', bootstrap: true,
    idleTimeout: 120, log: () => {},
  }, () => ({
    async open() {},
    fetch: () => new Response('old'),
    async close() {},
  }));
  deployments.push(old);
  await old.ready;

  const active = serveWithHandoff({
    directory: dir, port: 0, hostname: '127.0.0.1', advertiseHost: '127.0.0.1',
    secret: 'isolated-fixture-secret-at-least-32-characters', compatibility: 'test-v1',
    idleTimeout: 120, log: () => {},
  }, () => ({
    async open() {},
    fetch(request) {
      ownerHits++;
      if (new URL(request.url).pathname === '/gzip') {
        return new Response(gz, {
          headers: {
            'content-type': 'text/plain',
            'content-encoding': 'gzip',
            'content-length': String(gz.byteLength),
            'keep-alive': 'timeout=5',
          },
        });
      }
      return new Response('ok');
    },
    async close() {},
  }));
  deployments.push(active);
  await active.ready;

  // The retired old instance stays listening and forwards requests to the active owner.
  const res = await fetch(`http://127.0.0.1:${old.server.port}/gzip`, {
    headers: { connection: 'keep-alive', 'keep-alive': 'timeout=5' },
  });
  expect(res.status).toBe(200);
  expect(res.headers.has('keep-alive')).toBe(false);
  expect(await res.text()).toBe('forwarded-gzip-body');
  expect(ownerHits).toBe(1);
});
