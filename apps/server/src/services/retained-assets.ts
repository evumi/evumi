import { mkdir, readdir, readFile, copyFile, link, unlink, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve, join, dirname } from 'node:path';

/** Keep build-hashed assets reachable for browser tabs that span a deployment. Only publish
 * complete files; concurrent candidate containers may prepare the same asset directory. */
export async function retainAssets(clientDirectory: string, cacheDirectory: string) {
  const source = resolve(clientDirectory, 'assets');
  const target = resolve(cacheDirectory, 'assets');
  async function copy(directory: string, relative: string) {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT' && directory === source) return; throw error; }
    for (const entry of entries) {
      const from = join(directory, entry.name), name = join(relative, entry.name);
      if (entry.isDirectory()) { await copy(from, name); continue; }
      if (!entry.isFile()) continue;
      const to = join(target, name);
      await mkdir(dirname(to), { recursive: true, mode: 0o700 });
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
  }
  await copy(source, '');
}

export async function retainedAsset(cacheDirectory: string, pathname: string): Promise<string | undefined> {
  if (!pathname.startsWith('/assets/')) return;
  const root = resolve(cacheDirectory, 'assets');
  const file = resolve(cacheDirectory, '.' + pathname);
  if (!file.startsWith(root + '/')) return;
  try { if ((await lstat(file)).isFile()) return file; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
