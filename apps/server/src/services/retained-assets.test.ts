import { test, expect } from 'bun:test';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { retainAssets, retainedAsset } from './retained-assets';

test('old page chunks remain available after the original release is removed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'evumi-assets-'));
  const old = join(root, 'old'), next = join(root, 'next'), cache = join(root, 'cache');
  try {
    for (const dir of [old, next]) await mkdir(join(dir, 'assets'), { recursive: true });
    await writeFile(join(old, 'assets/page-a1.js'), 'old page');
    await writeFile(join(next, 'assets/page-b2.js'), 'new page');
    await Promise.all([retainAssets(old, cache), retainAssets(old, cache)]);
    await retainAssets(next, cache);
    await rm(old, { recursive: true });
    expect(await readFile((await retainedAsset(cache, '/assets/page-a1.js'))!, 'utf8')).toBe('old page');
    expect(await readFile((await retainedAsset(cache, '/assets/page-b2.js'))!, 'utf8')).toBe('new page');
    expect(await retainedAsset(cache, '/assets/../control.sqlite')).toBeUndefined();
    expect(await retainedAsset(cache, '/api/me')).toBeUndefined();
    await writeFile(join(next, 'assets/page-a1.js'), 'conflicting page');
    await expect(retainAssets(next, cache)).rejects.toThrow('different contents');
    expect(await readFile((await retainedAsset(cache, '/assets/page-a1.js'))!, 'utf8')).toBe('old page');
  } finally { await rm(root, { recursive: true, force: true }); }
});
