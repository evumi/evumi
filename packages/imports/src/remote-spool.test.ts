import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ObjectStore } from '@evumi/shared/object-store';
import { remoteSpool } from './remote-spool';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), 'evumi-spool-test-')); dirs.push(dir); return dir; };
const id = '0b6a9a62-6d3e-4f0e-9d7c-2f4c1b0a7e11';

function memoryStore() {
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  const client = {
    file: (key: string) => Object.assign(new Blob(objects.has(key) ? [objects.get(key)!] : []), { exists: async () => objects.has(key) }),
    write: async (key: string, data: string | Blob) => {
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(await data.arrayBuffer());
      objects.set(key, bytes); return bytes.length;
    },
    list: async ({ prefix }: { prefix: string }) => ({ contents: [...objects.keys()].filter(k => k.startsWith(prefix)).map(key => ({ key })), isTruncated: false }),
    delete: async (key: string) => { objects.delete(key); },
  };
  return { objects, store: { client, key: (...parts: string[]) => ['p', ...parts].join('/') } as unknown as ObjectStore };
}

test('a spool uploaded by the app is restored byte for byte on another node', async () => {
  const app = scratch(), analytics = scratch();
  const { store, objects } = memoryStore();
  mkdirSync(join(app, id, 'package'), { recursive: true });
  writeFileSync(join(app, id, 'ce-spool.json'), '{"spec":{}}');
  writeFileSync(join(app, id, 'package', 'part-1.bin'), Buffer.alloc(70_000, 7));
  symlinkSync('/etc/passwd', join(app, id, 'package', 'escape'));
  const spool = remoteSpool(store);
  expect(await spool.upload(app, id)).toBe(true);
  expect([...objects.keys()].sort()).toEqual([`p/imports/${id}/.complete.json`, `p/imports/${id}/ce-spool.json`, `p/imports/${id}/package/part-1.bin`]);
  // A stale partial copy on the analytics node is replaced, not merged.
  mkdirSync(join(analytics, id), { recursive: true });
  writeFileSync(join(analytics, id, 'leftover'), 'x');
  expect(await spool.download(analytics, id)).toBe(true);
  expect(readFileSync(join(analytics, id, 'ce-spool.json'), 'utf8')).toBe('{"spec":{}}');
  expect(readFileSync(join(analytics, id, 'package', 'part-1.bin')).equals(Buffer.alloc(70_000, 7))).toBe(true);
  expect(existsSync(join(analytics, id, 'leftover'))).toBe(false);
  await spool.remove(id);
  expect(objects.size).toBe(0);
});

test('an upload without its marker is never downloaded', async () => {
  const { store, objects } = memoryStore();
  objects.set(`p/imports/${id}/source.bin`, new Uint8Array([1]));
  expect(await remoteSpool(store).download(scratch(), id)).toBe(false);
});

test('a spool that is already gone locally is not uploaded', async () => {
  const { store, objects } = memoryStore();
  expect(await remoteSpool(store).upload(scratch(), id)).toBe(false);
  expect(objects.size).toBe(0);
});

test('marker entries cannot escape the spool directory', async () => {
  const { store, objects } = memoryStore();
  for (const path of ['../outside', 'a/../../b', '/abs', 'a\\..\\b']) {
    objects.set(`p/imports/${id}/.complete.json`, new TextEncoder().encode(JSON.stringify({ files: [{ path, bytes: 1 }] })));
    await expect(remoteSpool(store).download(scratch(), id)).rejects.toThrow('Invalid remote import spool entry');
  }
});

test('import IDs are validated before any key is built', async () => {
  const { store } = memoryStore();
  await expect(remoteSpool(store).remove('../other')).rejects.toThrow('Invalid import ID');
});
