import { expect, test } from 'bun:test';
import { loadUpstream } from './load-upstream';

test('a temporary chunk failure recovers without losing the first queued event', async () => {
  let attempts = 0;
  const waits: number[] = [];
  const upstream = { track() {} };
  expect(await loadUpstream(async () => {
    if (++attempts === 1) throw new Error('ChunkLoadError');
    return upstream;
  }, async ms => { waits.push(ms); })).toBe(upstream);
  expect(attempts).toBe(2);
  expect(waits).toEqual([250]);
});

test('persistent script failures stop after three attempts and preserve the error', async () => {
  const error = new Error('ChunkLoadError');
  let attempts = 0;
  const waits: number[] = [];
  await expect(loadUpstream(async () => { attempts++; throw error; }, async ms => { waits.push(ms); })).rejects.toBe(error);
  expect(attempts).toBe(3);
  expect(waits).toEqual([250, 1000]);
});
