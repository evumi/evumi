import { mkdir, readdir, readFile, copyFile, link, unlink, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve, join, dirname } from 'node:path';

const COPY_CONCURRENCY = 16;

function isPrecompressedSidecar(name: string): boolean {
  return name.endsWith('.br') || name.endsWith('.gz');
}

/** Keep build-hashed assets reachable for browser tabs that span a deployment. Only publish
 * complete files; concurrent candidate containers may prepare the same asset directory. */
export async function retainAssets(clientDirectory: string, cacheDirectory: string) {
  const source = resolve(clientDirectory, 'assets');
  const target = resolve(cacheDirectory, 'assets');
  const files: Array<{ from: string; to: string }> = [];

  async function collect(directory: string, relative: string) {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT' && directory === source) return; throw error; }
    for (const entry of entries) {
      const from = join(directory, entry.name), name = join(relative, entry.name);
      if (entry.isDirectory()) { await collect(from, name); continue; }
      if (!entry.isFile() || isPrecompressedSidecar(entry.name)) continue;
      files.push({ from, to: join(target, name) });
    }
  }

  await collect(source, '');
  if (!files.length) return;

  const createdDirs = new Set<string>();
  let cursor = 0;

  async function syncOne({ from, to }: { from: string; to: string }) {
    const dir = dirname(to);
    if (!createdDirs.has(dir)) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      createdDirs.add(dir);
    }
    // Fast path when destination already exists: avoid temp file write + link + unlink.
    try {
      const [fromStat, toStat] = await Promise.all([lstat(from), lstat(to)]);
      if (fromStat.size !== toStat.size) {
        throw new Error('A retained asset name has different contents; keep build filenames immutable');
      }
      const [a, b] = await Promise.all([readFile(from), readFile(to)]);
      if (!a.equals(b)) {
        throw new Error('A retained asset name has different contents; keep build filenames immutable');
      }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const temporary = to + '.pending-' + crypto.randomUUID();
    try {
      await copyFile(from, temporary, constants.COPYFILE_EXCL);
      try { await link(temporary, to); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (!(await readFile(temporary)).equals(await readFile(to))) {
          throw new Error('A retained asset name has different contents; keep build filenames immutable');
        }
      }
    } finally { await unlink(temporary).catch(() => {}); }
  }

  async function worker() {
    while (cursor < files.length) {
      await syncOne(files[cursor++]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(COPY_CONCURRENCY, files.length) }, () => worker()));
}

export async function retainedAsset(cacheDirectory: string, pathname: string): Promise<string | undefined> {
  if (!pathname.startsWith('/assets/') || isPrecompressedSidecar(pathname)) return;
  const root = resolve(cacheDirectory, 'assets');
  const file = resolve(cacheDirectory, '.' + pathname);
  if (!file.startsWith(root + '/')) return;
  try { if ((await lstat(file)).isFile()) return file; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
