import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OwnershipFile, validOwner } from './ownership';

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

test('owners are private addresses or single-label private names', () => {
 const owner = (url: string) => ({ id: 'container-one', url, compatibility: 'v1' });
 for (const url of ['http://172.18.0.2:8787/', 'http://10.0.0.4:9001/', 'http://analytics--i01jbx7k:9001/'])
  expect(validOwner(owner(url))).toBeTrue();
 for (const url of ['http://8.8.8.8:9001/', 'http://evil.example.com:9001/', 'http://analytics--i01:9001/x',
  'http://-bad:9001/', 'http://analytics--i01/', 'https://analytics--i01:9001/', 'http://12345:9001/'])
  expect(validOwner(owner(url))).toBeFalse();
});
