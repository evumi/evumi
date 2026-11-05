import { lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { listKeys, type ObjectStore } from '@evumi/shared/object-store';
import { importDirectory } from './spool';

type Marker = { files: { path: string; bytes: number }[] };
const markerName = '.complete.json';

/**
 * Carries an import spool between the app and analytics when they run on different nodes. The
 * loaders still verify every checksum, so a missing or partial copy fails the import instead of
 * importing it.
 */
export function remoteSpool(store: ObjectStore) {
  const prefix = (id: string) => store.key('imports', id) + '/';
  return {
    /** Uploads the local spool, marker last. A spool already gone locally is left to fail at load. */
    async upload(root: string, id: string) {
      const dir = importDirectory(root, id);
      if (!(await lstat(dir).catch(() => null))?.isDirectory()) return false;
      const files: Marker['files'] = [];
      for (const path of await walk(dir)) {
        const name = relative(dir, path).split(sep).join('/');
        if (name === markerName) continue;
        const bytes = await store.client.write(prefix(id) + name, Bun.file(path));
        files.push({ path: name, bytes });
      }
      await store.client.write(prefix(id) + markerName, JSON.stringify({ files } satisfies Marker), { type: 'application/json' });
      return true;
    },
    /** Replaces the local spool with the uploaded one; returns false when no complete upload exists. */
    async download(root: string, id: string) {
      const dir = importDirectory(root, id);
      const marker = store.client.file(prefix(id) + markerName);
      if (!(await marker.exists())) return false;
      const { files } = JSON.parse(await marker.text()) as Marker;
      await rm(dir, { recursive: true, force: true });
      for (const file of files) {
        if (!validRelative(file.path)) throw new Error('Invalid remote import spool entry');
        const target = join(dir, ...file.path.split('/'));
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        const bytes = await Bun.write(target, store.client.file(prefix(id) + file.path));
        if (bytes !== file.bytes) throw new Error('Remote import spool is incomplete');
      }
      return true;
    },
    async removeLocal(root: string, id: string) { await rm(importDirectory(root, id), { recursive: true, force: true }); },
    async remove(id: string) {
      importDirectory('/', id);
      // Marker first, so a concurrent download never sees a complete-looking partial spool.
      await store.client.delete(prefix(id) + markerName);
      for await (const { key } of listKeys(store.client, prefix(id))) await store.client.delete(key);
    },
  };
}
export type RemoteSpool = ReturnType<typeof remoteSpool>;

async function walk(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    // Spools contain only regular files and directories; anything else is not uploaded.
    if (entry.isDirectory()) found.push(...await walk(path));
    else if (entry.isFile()) found.push(path);
  }
  return found;
}
const validRelative = (path: string) => typeof path === 'string' && path.length > 0 && path.length < 512
  && path.split('/').every(part => part && part !== '.' && part !== '..' && !part.includes('\\'));
