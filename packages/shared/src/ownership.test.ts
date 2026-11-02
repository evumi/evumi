import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OwnershipFile } from './ownership';

test('only the same compatible owner can reclaim after process restart', () => {
 const dir = mkdtempSync(join(tmpdir(), 'owner-restart-'));
 try {
  const lease = new OwnershipFile(dir);
  const owner = { id: 'container-one', url: 'http://172.18.0.2:8787/', compatibility: 'v1' };
  lease.change(null, { phase: 'active', owner });
  expect(lease.recoverOwnProcess({ ...owner, id: 'other-container' })).toBeNull();
  expect(lease.recoverOwnProcess({ ...owner, compatibility: 'incompatible' })).toBeNull();
  const recovered = lease.recoverOwnProcess(owner);
  expect(recovered).toMatchObject({ generation: 2, phase: 'opening', owner });
  lease.change(recovered, { phase: 'fenced', owner });
  expect(lease.recoverOwnProcess(owner)).toBeNull();
 } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('restart recovery never removes another mutation lock', () => {
 const dir = mkdtempSync(join(tmpdir(), 'owner-lock-'));
 try {
  const lease = new OwnershipFile(dir);
  const owner = { id: 'container-one', url: 'http://172.18.0.2:8787/', compatibility: 'v1' };
  const initial = lease.change(null, { phase: 'active', owner });
  mkdirSync(join(dir, 'mutation.lock'));
  expect(() => lease.recoverOwnProcess(owner)).toThrow('Ownership update in progress');
  expect(lease.read()).toEqual(initial);
 } finally { rmSync(dir, { recursive: true, force: true }); }
});
