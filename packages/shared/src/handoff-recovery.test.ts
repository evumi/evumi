import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveWithHandoff, type HandoffOptions, type OwnedRuntime } from './handoff';
import { OwnershipFile, type Ownership } from './ownership';
import type { RestartIdentity } from './restart-owner';
import { OpenFailure } from './runtime-cleanup';
import { abandonOn, settleOrAbort, shutdownGraceMs } from './shutdown';

const deployments: ReturnType<typeof serveWithHandoff>[] = [], directories: string[] = [];
afterEach(async () => {
  for (const d of deployments.splice(0)) { await d.close().catch(() => {}); d.server.stop(true); }
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});
/** For a 1 s grace period on a busy machine. Without the limits under test these waits take at least 5 s or never end. */
const bounded = 3000;
const secret = 'isolated-fixture-secret-at-least-32-characters';
const restored = (id: string): RestartIdentity => ({ id, canRecover: true, source: 'restored', store: 'platform', others: false });
const created = (id: string, others = false): RestartIdentity => ({ id, canRecover: true, source: 'created', store: 'platform', others });
const gone = { id: 'old-container', url: 'http://127.0.0.1:1/', compatibility: 'v1' };

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'evumi-stranded-')); directories.push(directory);
  const lease = new OwnershipFile(directory), lines: string[] = [];
  let open = 0, maximum = 0, opens = 0;
  const start = (identity: RestartIdentity | undefined, runtime: Partial<OwnedRuntime> = {}, options: Partial<HandoffOptions> = {}) => {
    const d = serveWithHandoff({ directory, port: 0, hostname: '127.0.0.1', advertiseHost: '127.0.0.1', secret, compatibility: 'v1', bootstrap: true,
      handoffTimeoutMs: 300, shutdownGraceMs: 1000, log: line => lines.push(line), identity, ...options }, () => {
      let mine = false;
      return { async open() { opens++; mine = true; maximum = Math.max(maximum, ++open); }, fetch: () => new Response('ok'),
        async close() { if (mine) { mine = false; open--; } }, ...runtime };
    });
    deployments.push(d); return d;
  };
  const strand = (phase: Ownership['phase'], owner = gone) => lease.change(lease.change(null, { phase: 'active', owner }), { phase, owner });
  return { directory, lease, lines, start, strand, opens: () => opens, maximum: () => maximum };
}

for (const phase of ['active', 'draining', 'opening'] as const) {
  test(`the same restarted container reclaims a record left ${phase}`, async () => {
    const f = fixture(); f.strand(phase);
    const d = f.start(restored('old-container')); await d.ready;
    expect(f.lease.read()).toMatchObject({ phase: 'active', generation: 4, owner: { id: 'old-container' } });
    expect(f.lines).toContainEqual(expect.stringMatching(new RegExp(`recovered ownership generation=3 from=${phase} identityStore=platform`)));
  });
  test(`a container without that identity never takes a record left ${phase}`, async () => {
    const f = fixture(), before = f.strand(phase);
    const d = f.start(created('new-container')); await expect(d.ready).rejects.toThrow('before handoff deadline');
    expect(f.lease.read()).toEqual(before); expect(f.opens()).toBe(0);
    const line = f.lines.find(value => value.includes('admission failed'))!;
    expect(line).toContain(`reason=identity-missing phase=${phase} generation=2`);
    expect(f.lines.join()).not.toContain('old-container'); expect(f.lines.join()).not.toContain('127.0.0.1');
  });
}

test('fenced, paused and retired records are never reclaimed, even by their own container', async () => {
  for (const phase of ['fenced', 'paused', 'retired'] as const) {
    const f = fixture(), before = f.strand(phase);
    await expect(f.start(restored('old-container')).ready).rejects.toThrow();
    expect(f.lease.read()).toEqual(before); expect(f.opens()).toBe(0);
    expect(f.lines.join('\n')).toContain(`reason=${phase}`);
  }
});

test('diagnostics separate a foreign identity, another version and a held lock', async () => {
  for (const [identity, compatibility, reason] of [[created('new', true), 'v1', 'identity-mismatch'], [restored('new'), 'v1', 'identity-mismatch'], [created('new'), 'v2', 'incompatible-owner']] as const) {
    const f = fixture(); f.strand('draining');
    await expect(f.start(identity, {}, { compatibility }).ready).rejects.toThrow();
    expect(f.lines.join('\n')).toContain(`reason=${reason}`);
  }
  const f = fixture(), before = f.strand('draining'); mkdirSync(join(f.directory, 'mutation.lock'));
  await expect(f.start(restored('old-container')).ready).rejects.toThrow('requires recovery');
  expect(f.lines.join('\n')).toContain('reason=record-locked');
  expect(f.lease.read()).toEqual(before); expect(f.lease.locked()).toBeTrue();
});

test('a second live process with a copied identity is refused', async () => {
  const f = fixture(), first = f.start(restored('copied')); await first.ready;
  const before = f.lease.read();
  await expect(f.start(restored('copied')).ready).rejects.toThrow('presents this instance identity');
  expect(f.lease.read()).toEqual(before); expect(f.opens()).toBe(1);
  expect(f.lines.join('\n')).toContain('reason=identity-duplicated');
});

test('different containers contending for a vacant record admit one writer at a time', async () => {
  const f = fixture(); f.lease.change(f.strand('draining'), { phase: 'vacant', owner: null });
  const all = ['a', 'b', 'c'].map(id => f.start(created(id), {}, { handoffTimeoutMs: 5000 }));
  await Promise.all(all.map(d => d.ready));
  expect(f.maximum()).toBe(1);
});

test('shutdown gives up on a queue that never closes, closes the database and releases the record', async () => {
  const f = fixture(); let database = 'open';
  const d = f.start(created('a'), { async close(signal) { await settleOrAbort(new Promise(() => {}), () => {}, signal, 10); database = 'closed'; } }); await d.ready;
  const started = performance.now(); await d.close();
  expect(performance.now() - started).toBeLessThan(bounded);
  expect(database).toBe('closed'); expect(f.lease.read()?.phase).toBe('vacant');
});

test('shutdown does not wait forever for a request, and a failed close still fences', async () => {
  const f = fixture(); const hung = Promise.withResolvers<Response>();
  const d = f.start(created('a'), { fetch: () => hung.promise }); await d.ready;
  const request = fetch(d.owner.url).catch(() => {}); await Bun.sleep(30);
  await d.close(); expect(f.lease.read()?.phase).toBe('vacant');
  expect(f.lines.join('\n')).toContain('reason=drain-timeout');
  hung.resolve(new Response()); await request;
  const g = fixture(), bad = g.start(created('a'), { async close() { throw new Error('still open'); } }); await bad.ready;
  await expect(bad.close()).rejects.toThrow('still open');
  expect(g.lease.read()?.phase).toBe('fenced');
});

test('a held record lock does not keep the database open, and nothing is released', async () => {
  const f = fixture(); let closed = false;
  const d = f.start(created('a'), { async close() { closed = true; } }); await d.ready;
  const before = f.lease.read(); mkdirSync(join(f.directory, 'mutation.lock'));
  await expect(d.close()).rejects.toThrow('requires recovery');
  expect(closed).toBeTrue(); expect(f.lease.read()).toEqual(before);
});

test('a slow database close is reported but never cut short', async () => {
  const f = fixture(); const gate = Promise.withResolvers<void>();
  const d = f.start(created('a'), { close: () => gate.promise }); await d.ready;
  const closing = d.close(); await Bun.sleep(1100);
  expect(f.lease.read()?.phase).toBe('draining');
  expect(f.lines.join('\n')).toContain('reason=shutdown-timeout stage=close');
  gate.resolve(); await closing; expect(f.lease.read()?.phase).toBe('vacant');
});

test('a recovered container that cannot open its queue leaves a vacant record, not a stranded one', async () => {
  const f = fixture();
  // The version it replaced long ago is still named in the record, but is gone.
  f.lease.change(f.lease.change(null, { phase: 'active', owner: gone }), { phase: 'active', owner: { ...gone, id: 'mine' }, previous: gone });
  const d = f.start(restored('mine'), { async open() { throw new OpenFailure('queue', new Error('getaddrinfo ENOTFOUND secret-host')); } });
  await expect(d.ready).rejects.toThrow('activation failed');
  expect(f.lease.read()).toMatchObject({ phase: 'vacant', owner: null });
  expect(f.lines.join('\n')).toContain('reason=queue-open-failed'); expect(f.lines.join('\n')).not.toContain('secret-host');
  await f.start(created('next')).ready;
});

test('an owner that is briefly unreachable is asked again before admission fails', async () => {
  const f = fixture(), old = f.start(created('old')); await old.ready;
  const port = old.server.port!, state = f.lease.read()!;
  const away = f.lease.change(state, { phase: 'active', owner: { ...state.owner!, url: 'http://127.0.0.1:1/' } });
  const next = f.start(created('next'), {}, { handoffTimeoutMs: 5000 }); await Bun.sleep(400);
  f.lease.change(away, { phase: 'active', owner: { ...state.owner!, url: `http://127.0.0.1:${port}/` } });
  await next.ready;
  expect(f.lease.read()?.owner?.id).toBe('next'); expect(f.maximum()).toBe(1);
});

test('a shutdown right after activation is a clean stop, not a failed admission', async () => {
  const f = fixture();
  const d = f.start(created('a'), { async open() { setTimeout(() => { void d.close(); }, 5); } });
  await d.ready; await d.close();
  expect(f.lease.read()?.phase).toBe('vacant');
});

test('the shutdown grace period is validated', () => {
  expect(shutdownGraceMs({})).toBe(8000); expect(shutdownGraceMs({ EVUMI_SHUTDOWN_GRACE_MS: '50000' })).toBe(50_000);
  for (const value of ['0', '999', '1e4', '-1', '600001']) expect(() => shutdownGraceMs({ EVUMI_SHUTDOWN_GRACE_MS: value })).toThrow('EVUMI_SHUTDOWN_GRACE_MS');
});

test('a refused duplicate identity never opens a record that is still opening, even while it stops', async () => {
  const f = fixture(), gate = Promise.withResolvers<void>();
  const first = f.start(restored('copied'), { open: () => gate.promise }); await Bun.sleep(30);
  expect(f.lease.read()?.phase).toBe('opening');
  const second = f.start(restored('copied'), {}, { idlePollMs: 5 });
  await expect(second.ready).rejects.toThrow('presents this instance identity');
  await Bun.sleep(50); await second.close();
  expect(f.opens()).toBe(0); expect(f.lease.read()?.phase).toBe('opening');
  gate.resolve(); await first.ready;
});

const offer = (owner: ReturnType<typeof serveWithHandoff>['owner'], id = 'next') => fetch(new URL('/_evumi/handoff', owner.url), {
  method: 'POST', headers: { 'x-evumi-handoff-auth': secret }, body: JSON.stringify({ id, url: 'http://127.0.0.1:1/', compatibility: 'v1' }) });

test('the owner keeps serving while it checks a candidate, and refuses it if a shutdown began', async () => {
  const f = fixture(), answer = Promise.withResolvers<boolean>();
  const d = f.start(created('a'), {}, { candidateAnswers: () => answer.promise }); await d.ready;
  const pending = offer(d.owner); await Bun.sleep(50);
  const started = performance.now();
  expect(await (await fetch(d.owner.url)).text()).toBe('ok');
  expect((await fetch(new URL('/_evumi/ready', d.owner.url))).status).toBe(200);
  expect(performance.now() - started).toBeLessThan(500);
  const closing = d.close(); answer.resolve(true);
  expect((await pending).status).toBe(409); await closing;
  expect(f.lease.read()?.phase).toBe('vacant');
});

test('a shutdown during a handoff drain stays inside its grace period', async () => {
  const f = fixture(), hung = Promise.withResolvers<Response>(); let closed = false;
  const d = f.start(created('a'), { fetch: () => hung.promise, async close() { closed = true; } }, { candidateAnswers: async () => true, handoffTimeoutMs: 5000 }); await d.ready;
  const request = fetch(d.owner.url).catch(() => {}); await Bun.sleep(30);
  const pending = offer(d.owner).catch(() => undefined); await Bun.sleep(50);
  expect(f.lease.read()?.phase).toBe('draining');
  const started = performance.now(); await d.close();
  expect(performance.now() - started).toBeLessThan(bounded);
  expect(closed).toBeTrue(); expect(f.lease.read()?.phase).toBe('vacant');
  hung.resolve(new Response()); await Promise.all([request, pending]);
});

test('a shutdown abandons an open that waits for a queue, closes the database and strands nothing', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'evumi-stranded-')); directories.push(directory);
  let database = 'closed';
  const d = serveWithHandoff({ directory, port: 0, hostname: '127.0.0.1', advertiseHost: '127.0.0.1', secret, compatibility: 'v1', bootstrap: true, shutdownGraceMs: 1000, log() {}, identity: created('a') }, signal => ({
    async open() { database = 'open'; await abandonOn(signal, new Promise(() => {})); }, fetch: () => new Response(), async close() { database = 'closed'; } }));
  deployments.push(d); void d.ready.catch(() => {}); await Bun.sleep(30);
  expect(database).toBe('open');
  const started = performance.now(); await d.close();
  expect(performance.now() - started).toBeLessThan(bounded);
  expect(database).toBe('closed'); expect(new OwnershipFile(directory).read()?.phase).toBe('vacant');
});

test('giving the database back does not wait for a slow previous version beyond the grace period', async () => {
  const f = fixture(), gate = Promise.withResolvers<void>(); let reopening = false;
  const old = f.start(created('old'), { async open() { if (reopening) await gate.promise; } }); await old.ready;
  const next = f.start(created('next'), {}, { handoffTimeoutMs: 5000 }); await next.ready;
  reopening = true;
  const started = performance.now(); await next.close();
  expect(performance.now() - started).toBeLessThan(bounded);
  expect(f.lease.read()).toMatchObject({ phase: 'opening', owner: { id: 'old' } });
  gate.resolve(); await Bun.sleep(100); expect(f.lease.read()?.phase).toBe('active');
});
