import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveWithHandoff } from './handoff';
import type { Owner } from './ownership';
import { OwnershipFile } from './ownership';
import { CutoverFile } from './cutover';

const internalSecret = 'internal-proof-'.repeat(4);
const migrationSecret = 'migration-proof-'.repeat(4);
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'evumi-cutover-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  let sourceOpen = false, targetOpen = false;
  let maximum = 0, writes = 0, failPublish = false;
  let blocked: Promise<void> | undefined;
  let activationDelay = 0;
  const target = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request): Promise<Response> {
    if (new URL(request.url).pathname === '/_evumi/owner') {
      if (request.headers.get('x-evumi-handoff-auth') !== internalSecret) return new Response(null, { status: 404 });
      return Response.json({ ...owner, ready: targetOpen });
    }
    while (!targetOpen) await Bun.sleep(5);
    if (request.method === 'POST') writes++;
    return Response.json({ writer: 'target', writes, body: request.method === 'POST' ? await request.text() : '' });
  } });
  const owner: Owner = { id: 'target', url: `http://127.0.0.1:${target.port}/`, compatibility: 'test-v1' };
  cleanup.push(() => target.stop(true));
  const options = { directory, port: 0, hostname: '127.0.0.1', advertiseHost: '127.0.0.1',
    secret: internalSecret, compatibility: 'test-v1', bootstrap: true, requestTimeoutMs: 2000,
    cutover: { id: 'move-1', secret: migrationSecret, async publish() {
      if (failPublish) { failPublish = false; throw new Error('Lost publication response'); }
      expect(new CutoverFile(directory).read()?.phase).toBe('committed');
      expect(sourceOpen).toBe(false);
      if (activationDelay) setTimeout(() => { targetOpen = true; }, activationDelay);
      else targetOpen = true;
      maximum = Math.max(maximum, Number(sourceOpen) + Number(targetOpen));
    } },
  };
  function start() {
    const deployment = serveWithHandoff(options, () => ({
      async open() { sourceOpen = true; maximum = Math.max(maximum, Number(sourceOpen) + Number(targetOpen)); },
      async fetch(request) {
        if (blocked) await blocked;
        if (request.method === 'POST') writes++;
        return Response.json({ writer: 'source', writes });
      },
      async prepareCutover() {},
      async quiesce() { sourceOpen = false; },
      async close() { sourceOpen = false; },
    }));
    cleanup.push(() => deployment.close());
    return deployment;
  }
  const deployment = start();
  async function command(action: string, targetOwner = owner, secret = migrationSecret) {
    const response = await fetch(`http://127.0.0.1:${deployment.server.port}/_evumi/cutover`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-evumi-handoff-auth': internalSecret, 'x-evumi-migration-token': secret },
      body: JSON.stringify({ id: 'move-1', action, ...(action === 'commit' ? { target: targetOwner } : {}) }),
    });
    return { status: response.status, body: await response.json() };
  }
  return { directory, deployment, start, command, owner, base: `http://127.0.0.1:${deployment.server.port}`, maximum: () => maximum,
    delayTargetOpen: (ms: number) => { activationDelay = ms; },
    failNextPublish: () => { failPublish = true; }, block: (promise?: Promise<void>) => { blocked = promise; } };
}

test('paused requests continue on the target exactly once after a durable commit', async () => {
  const f = fixture(); await f.deployment.ready;
  expect((await f.command('prepare')).status).toBe(200);
  expect((await f.command('pause')).status).toBe(200);
  const requests = Array.from({ length: 10 }, (_, n) => fetch(f.base + '/write', { method: 'POST', body: String(n) }));
  await Bun.sleep(30);
  expect((await f.command('commit')).status).toBe(200);
  const bodies = await Promise.all(requests.map(async response => { const r = await response; expect(r.status).toBe(200); return r.json(); }));
  expect(bodies.map(b => b.writes).sort((a, b) => a - b)).toEqual([1,2,3,4,5,6,7,8,9,10]);
  expect(f.maximum()).toBe(1);
  expect((await f.command('resume')).status).toBe(409);
  expect(new OwnershipFile(f.directory).read()?.phase).toBe('retired');
});

test('a failed grant publication can be retried but cannot resume the old writer', async () => {
  const f = fixture(); await f.deployment.ready;
  await f.command('prepare'); await f.command('pause'); f.failNextPublish();
  expect((await f.command('commit')).status).toBe(503);
  expect(new CutoverFile(f.directory).read()?.phase).toBe('committed');
  expect((await f.command('resume')).status).toBe(409);
  expect((await f.command('commit', { compatibility: f.owner.compatibility, url: f.owner.url, id: f.owner.id })).status).toBe(200);
  expect((await fetch(f.base)).status).toBe(200);
  expect(f.maximum()).toBe(1);
});

test('a retired process restart forwards and never opens its old database', async () => {
  const f = fixture(); await f.deployment.ready;
  await f.command('prepare'); await f.command('pause'); await f.command('commit');
  await f.deployment.close();
  const restarted = f.start(); await restarted.ready;
  const response = await fetch(`http://127.0.0.1:${restarted.server.port}/`);
  expect((await response.json()).writer).toBe('target');
  expect(f.maximum()).toBe(1);
});

test('pause drains requests before stopping writers and abort restores local serving', async () => {
  const f = fixture(); await f.deployment.ready;
  await f.command('prepare');
  let release!: () => void;
  f.block(new Promise<void>(resolve => { release = resolve; }));
  const write = fetch(f.base + '/write', { method: 'POST', body: 'before' });
  await Bun.sleep(30);
  let paused = false;
  const pause = f.command('pause').then(result => { paused = true; return result; });
  await Bun.sleep(30); expect(paused).toBe(false);
  f.block(); release(); await (await write).text();
  expect((await pause).status).toBe(200);
  expect((await f.command('resume')).status).toBe(200);
  expect((await (await fetch(f.base)).json()).writer).toBe('source');
});

test('separate operator credential and authenticated target identity are required', async () => {
  const f = fixture(); await f.deployment.ready;
  expect((await f.command('prepare', f.owner, 'wrong')).status).toBe(404);
  expect((await f.command('pause')).status).toBe(409);
  await f.command('prepare'); await f.command('pause');
  expect((await f.command('commit', { ...f.owner, id: 'other' })).status).toBe(409);
  expect(new CutoverFile(f.directory).read()?.phase).toBe('paused');
});


test('publication does not forward waiting requests before the target runtime has opened', async () => {
  const f = fixture(); await f.deployment.ready;
  await f.command('prepare'); await f.command('pause');
  f.delayTargetOpen(250);
  await f.command('commit');
  const started = performance.now();
  const response = await fetch(f.base + '/write', { method: 'POST', body: 'once' });
  expect(response.status).toBe(200);
  expect((await response.json()).writes).toBe(1);
  expect(performance.now() - started).toBeGreaterThan(200);
});
