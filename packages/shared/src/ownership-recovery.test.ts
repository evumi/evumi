import { afterEach, expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backupVolume, inspectOwnership, recoverOwnership, type RecoveryRequest } from './ownership-recovery';
import { CutoverFile } from './cutover';
import { OwnershipFile, type Ownership } from './ownership';

const directories: string[] = [];
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });
const owner = { id: 'aaaaaaaa-1111-2222-3333-444444444444', url: 'http://10.9.8.7:8787/', compatibility: 'v1' };

async function stranded(phase: Ownership['phase'] = 'draining') {
  const root = mkdtempSync(join(tmpdir(), 'evumi-recovery-')); directories.push(root);
  const data = join(root, 'control'), directory = join(data, '.app-ownership'), backup = join(root, 'backup');
  mkdirSync(join(data, '.web-assets'), { recursive: true });
  writeFileSync(join(data, '.web-assets', 'x.js'), 'cache');
  writeFileSync(join(data, 'control.sqlite'), 'database'); writeFileSync(join(data, 'control.sqlite-wal'), 'committed but not checkpointed');
  const file = new OwnershipFile(directory);
  const record = file.change(file.change(null, { phase: 'active', owner }), { phase, owner });
  await backupVolume(directory, backup);
  const request: RecoveryRequest = { directory, backup, writersStopped: true, apply: true, probe: async () => false,
    expect: { generation: record.generation, phase, owner: owner.id } };
  return { root, data, directory, backup, file, record, request };
}

test('recovery moves a stranded record to the next vacant generation and leaves an audit trail', async () => {
  const f = await stranded();
  expect(readFileSync(join(f.backup, 'data', 'control.sqlite-wal'), 'utf8')).toBe('committed but not checkpointed');
  expect(existsSync(join(f.backup, 'data', '.web-assets'))).toBeFalse();
  // A check alone changes nothing.
  expect(await recoverOwnership({ ...f.request, apply: false })).toEqual({ applied: false, from: { generation: 2, phase: 'draining' }, generation: 3 });
  expect(f.file.read()).toEqual(f.record);
  expect(await recoverOwnership(f.request)).toEqual({ applied: true, from: { generation: 2, phase: 'draining' }, generation: 3 });
  expect(f.file.read()).toEqual({ protocol: 1, generation: 3, phase: 'vacant', owner: null });
  expect(f.file.locked()).toBeFalse();
  const audit = readFileSync(join(f.directory, 'recovery-audit.jsonl'), 'utf8');
  expect(audit.trim().split('\n').map(line => JSON.parse(line).event)).toEqual(['intent', 'completed']);
  expect(audit).not.toContain(owner.id); expect(audit).not.toContain('10.9.8.7');
  await expect(recoverOwnership(f.request)).rejects.toThrow('does not match');
});

test('recovery refuses anything it cannot verify, without touching the record', async () => {
  const f = await stranded();
  const refuse = async (change: Partial<RecoveryRequest>, message: string) => {
    await expect(recoverOwnership({ ...f.request, ...change })).rejects.toThrow(message);
    expect(f.file.read()).toEqual(f.record);
  };
  await refuse({ writersStopped: false }, 'every writer');
  await refuse({ expect: { ...f.request.expect, generation: 1 } }, 'does not match');
  await refuse({ expect: { ...f.request.expect, owner: 'someone-else' } }, 'does not match');
  await refuse({ probe: async () => true }, 'Something answers');
  await refuse({ staleLock: 'no-such-lock' }, 'another process is active');
  writeFileSync(join(f.data, 'new.sqlite'), ''); await refuse({}, 'added or removed'); rmSync(join(f.data, 'new.sqlite'));
  appendFileSync(join(f.data, 'control.sqlite-wal'), '!'); await refuse({}, 'changed after the backup');
  await expect(backupVolume(f.directory, join(f.data, 'inside'))).rejects.toThrow('outside the data volume');
  await expect(backupVolume(f.directory, f.backup)).rejects.toThrow('EEXIST');
});

test('a damaged backup or one for another generation is refused', async () => {
  const f = await stranded();
  appendFileSync(join(f.backup, 'data', 'control.sqlite'), 'x');
  await expect(recoverOwnership(f.request)).rejects.toThrow('damaged');
  const next = f.file.change(f.record, { phase: 'draining', owner });
  await expect(recoverOwnership({ ...f.request, expect: { ...f.request.expect, generation: next.generation } })).rejects.toThrow('different ownership record');
});

test('fenced needs an explicit decision and migration states are never recovered', async () => {
  const fenced = await stranded('fenced');
  await expect(recoverOwnership(fenced.request)).rejects.toThrow('--allow-fenced');
  expect((await recoverOwnership({ ...fenced.request, allowFenced: true })).applied).toBeTrue();
  for (const phase of ['paused', 'retired'] as const) {
    const f = await stranded(phase);
    await expect(recoverOwnership({ ...f.request, allowFenced: true })).rejects.toThrow('storage migration');
  }
  const f = await stranded(); new CutoverFile(f.directory).write({ id: 'migration', phase: 'paused' });
  await expect(recoverOwnership(f.request)).rejects.toThrow('storage migration');
});

test('a leftover lock is adopted only by its inspected token', async () => {
  const f = await stranded(), lock = join(f.directory, 'mutation.lock');
  mkdirSync(lock);
  await expect(recoverOwnership(f.request)).rejects.toThrow('mutation lock exists');
  const token = inspectOwnership(f.directory).staleLock!;
  await Bun.sleep(5); rmSync(lock, { recursive: true }); mkdirSync(lock); // Released and taken again.
  await expect(recoverOwnership({ ...f.request, staleLock: token })).rejects.toThrow('not the one that was inspected');
  mkdirSync(join(lock, 'recovery'));
  await expect(recoverOwnership({ ...f.request, staleLock: inspectOwnership(f.directory).staleLock! })).rejects.toThrow('Another recovery');
  expect(f.file.read()).toEqual(f.record); expect(f.file.locked()).toBeTrue();
  rmSync(join(lock, 'recovery'), { recursive: true });
  expect((await recoverOwnership({ ...f.request, staleLock: inspectOwnership(f.directory).staleLock! })).generation).toBe(3);
  expect(f.file.locked()).toBeFalse();
});
