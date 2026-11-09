import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ObjectStore } from '@evumi/shared/object-store';
import { GenerationBehind } from '@evumi/shared/lease';
import { ControlReplica } from './control-replica';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function scratch() { const dir = mkdtempSync(join(tmpdir(), 'evumi-replica-test-')); dirs.push(dir); return dir; }

/** In-memory S3 with the calls ControlReplica makes, including conditional PUTs on presigned URLs. */
function memoryStore() {
  const objects = new Map<string, string>();
  const etag = (key: string) => `"${Bun.hash(objects.get(key) ?? '')}"`;
  const fetch = (async (url: string, init: RequestInit) => {
    const key = url.slice('memory://'.length);
    const headers = new Headers(init.headers);
    const match = headers.get('if-match'), none = headers.get('if-none-match');
    if (match ? !objects.has(key) || etag(key) !== match : none === '*' && objects.has(key)) return new Response(null, { status: 412 });
    objects.set(key, String(init.body));
    return new Response(null, { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  const client = {
    file: (key: string) => ({
      exists: async () => objects.has(key),
      text: async () => objects.get(key)!,
      stat: async () => ({ etag: etag(key) }),
      write: async (data: string) => { objects.set(key, data); },
    }),
    presign: (key: string) => `memory://${key}`,
    list: async ({ prefix }: { prefix: string }) => ({ contents: [...objects.keys()].filter(k => k.startsWith(prefix)).map(key => ({ key })), isTruncated: false }),
    delete: async (key: string) => { objects.delete(key); },
  };
  const store = {
    config: { bucket: 'evumi-test', prefix: 'p', region: 'auto', useSsl: true, accessKeyId: 'AKIA-test', secretAccessKey: 'secret-value-never-in-files' },
    client, key: (...parts: string[]) => ['p', ...parts].join('/'),
  } as unknown as ObjectStore;
  return { store, objects, fetch };
}

/**
 * Stands in for Litestream: `replicate` records the config it was given and runs until SIGTERM;
 * `restore -o out` copies the seed database (if any) to out. Logs every argv to calls.log.
 */
function fakeLitestream(dir: string, seed?: string, shutdownCode = 0) {
  const script = join(dir, 'litestream');
  writeFileSync(script, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(dir, 'calls.log'))}, JSON.stringify({ args, key: process.env.LITESTREAM_ACCESS_KEY_ID }) + '\\n');
if (args[0] === 'replicate') {
  fs.copyFileSync(args[2], ${JSON.stringify(join(dir, 'replicate.yml'))});
  process.on('SIGTERM', () => process.exit(${shutdownCode}));
  fs.writeFileSync(args[2] + '.ready', 'ready');
  setInterval(() => {}, 1000);
} else if (args[0] === 'restore') {
  const out = args[args.indexOf('-o') + 1];
  if (require('node:path').basename(out).startsWith('verify-')) {
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(args[2] + '.ready')) {
      if (Date.now() >= deadline) process.exit(2);
      await Bun.sleep(1);
    }
  }
  const seed = ${JSON.stringify(seed ?? '')};
  if (seed && fs.existsSync(seed)) fs.copyFileSync(seed, out);
  else if (!seed) { const db = new (require('bun:sqlite').Database)(out, { create: true }); db.close(); }
}
`);
  chmodSync(script, 0o755);
  return script;
}
const calls = (dir: string) => readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { args: string[]; key: string });

test('refuses to start an empty database without bootstrap', async () => {
  const dir = scratch();
  const { store, fetch } = memoryStore();
  const replica = new ControlReplica(store, join(dir, 'evumi.sqlite'), { fetch, bootstrap: false, binary: fakeLitestream(dir) });
  await expect(replica.open(1)).rejects.toThrow('EVUMI_LEASE_BOOTSTRAP');
  expect(existsSync(join(dir, 'evumi.sqlite'))).toBe(false);
  await replica.close();
});

test('refuses a generation that is not newer than the pointer', async () => {
  const dir = scratch();
  const { store, objects, fetch } = memoryStore();
  objects.set('p/control/CURRENT', JSON.stringify({ generation: 4 }));
  const replica = new ControlReplica(store, join(dir, 'evumi.sqlite'), { fetch, bootstrap: true, binary: fakeLitestream(dir) });
  // The lease skips its counter past the pointer instead of retrying the same refusal.
  const error = await replica.open(4).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(GenerationBehind);
  expect((error as GenerationBehind).minimum).toBe(4);
  await replica.close();
});

test('seeds from an existing volume database and publishes the pointer after verification', async () => {
  const dir = scratch();
  const dbPath = join(dir, 'evumi.sqlite');
  const db = new Database(dbPath, { create: true }); db.exec('CREATE TABLE t (v TEXT); INSERT INTO t VALUES (\'kept\')'); db.close();
  const { store, objects, fetch } = memoryStore();
  const replica = new ControlReplica(store, dbPath, { fetch, bootstrap: false, binary: fakeLitestream(dir) });
  await replica.open(1);
  expect(JSON.parse(objects.get('p/control/CURRENT')!)).toEqual({ generation: 1 });
  // The volume file is the seed, not replaced by a restore.
  expect(new Database(dbPath).query('SELECT v FROM t').get()).toEqual({ v: 'kept' });
  const config = readFileSync(join(dir, 'replicate.yml'), 'utf8');
  expect(config).toContain('"p/control/gen-1"');
  expect(config).not.toContain('secret-value');
  expect(config).not.toContain('AKIA-test');
  expect(calls(dir).every(call => call.key === 'AKIA-test' && !call.args.join(' ').includes('secret-value'))).toBe(true);
  await replica.close();
});

test('restores the current generation, replaces stale local files and prunes older generations', async () => {
  const dir = scratch();
  const dbPath = join(dir, 'evumi.sqlite');
  const seed = join(dir, 'seed.sqlite');
  const db = new Database(seed, { create: true }); db.exec('CREATE TABLE t (v TEXT); INSERT INTO t VALUES (\'replica\')'); db.close();
  writeFileSync(dbPath, 'stale local file');
  const { store, objects, fetch } = memoryStore();
  objects.set('p/control/CURRENT', JSON.stringify({ generation: 2 }));
  objects.set('p/control/gen-1/ltx/0', 'old');
  objects.set('p/control/gen-2/ltx/0', 'previous');
  const replica = new ControlReplica(store, dbPath, { fetch, bootstrap: false, binary: fakeLitestream(dir, seed) });
  await replica.open(3);
  expect(new Database(dbPath).query('SELECT v FROM t').get()).toEqual({ v: 'replica' });
  const restore = calls(dir).find(call => call.args[0] === 'restore')!;
  expect(readFileSync(restore.args[2]!, 'utf8')).toContain('"p/control/gen-2"');
  expect(JSON.parse(objects.get('p/control/CURRENT')!)).toEqual({ generation: 3 });
  await Bun.sleep(20);
  expect(objects.has('p/control/gen-1/ltx/0')).toBe(false);
  expect(objects.has('p/control/gen-2/ltx/0')).toBe(true);
  await replica.close();
});

test('a missing replica behind an existing pointer never starts empty', async () => {
  const dir = scratch();
  const { store, objects, fetch } = memoryStore();
  objects.set('p/control/CURRENT', JSON.stringify({ generation: 1 }));
  const replica = new ControlReplica(store, join(dir, 'evumi.sqlite'), { fetch, bootstrap: true, binary: fakeLitestream(dir, join(dir, 'absent.sqlite')) });
  await expect(replica.open(2)).rejects.toThrow('refusing to start with an empty database');
  expect(objects.get('p/control/CURRENT')).toBe(JSON.stringify({ generation: 1 }));
  await replica.close();
});

test('the pointer only moves forward when an older generation publishes late', async () => {
  const dir = scratch();
  const { store, objects, fetch } = memoryStore();
  const dbPath = join(dir, 'evumi.sqlite');
  new Database(dbPath, { create: true }).close();
  const replica = new ControlReplica(store, dbPath, { fetch, bootstrap: false, binary: fakeLitestream(dir), uploadTimeoutMs: 5000 });
  // Generation 3 is verifying while generation 4 publishes.
  let published = false;
  const holds = () => {
    if (!published) { published = true; objects.set('p/control/CURRENT', JSON.stringify({ generation: 4 })); }
    return true;
  };
  const error = await replica.open(3, holds).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(GenerationBehind);
  expect(JSON.parse(objects.get('p/control/CURRENT')!)).toEqual({ generation: 4 });
  await replica.close();
});

test('a holding lost before publishing never moves the pointer', async () => {
  const dir = scratch();
  const { store, objects, fetch } = memoryStore();
  const dbPath = join(dir, 'evumi.sqlite');
  new Database(dbPath, { create: true }).close();
  const replica = new ControlReplica(store, dbPath, { fetch, bootstrap: false, binary: fakeLitestream(dir), uploadTimeoutMs: 5000 });
  await expect(replica.open(2, () => false)).rejects.toThrow('Lease lost');
  expect(objects.has('p/control/CURRENT')).toBe(false);
  await replica.close();
});

test('repeated online seeding never restores a prior replica over the live source file', async () => {
  const dir = scratch(), dbPath = join(dir, 'source.sqlite');
  const db = new Database(dbPath, { create: true });
  db.exec("CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('source-latest')");
  db.close();
  const { store, objects, fetch } = memoryStore();
  objects.set('p/control/CURRENT', JSON.stringify({ generation: 3 }));
  const replica = new ControlReplica(store, dbPath, { fetch, bootstrap: false, binary: fakeLitestream(dir) });
  await replica.seed(4);
  const verify = new Database(dbPath, { readonly: true });
  expect(verify.query('SELECT v FROM t').get()).toEqual({ v: 'source-latest' });
  verify.close();
  expect(calls(dir).filter(c => c.args[0] === 'restore').every(c => c.args[c.args.indexOf('-o') + 1] !== dbPath)).toBe(true);
  await replica.close();
});


test('a failed final replication sync prevents clean completion', async () => {
  const dir = scratch(), dbPath = join(dir, 'source.sqlite');
  new Database(dbPath, { create: true }).close();
  const { store, fetch } = memoryStore();
  const replica = new ControlReplica(store, dbPath, { fetch, bootstrap: false, binary: fakeLitestream(dir, undefined, 7) });
  await replica.seed(1);
  await expect(replica.close()).rejects.toThrow('final sync failed');
});
