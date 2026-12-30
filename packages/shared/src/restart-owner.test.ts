import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { restartOwner } from './restart-owner';
import { instanceState } from './host-platform';

// PID 1 is simulated here; tests/integration/restart-owner.py runs the same code in real containers.
const real = { pid: Object.getOwnPropertyDescriptor(process, 'pid')!, platform: Object.getOwnPropertyDescriptor(process, 'platform')! };
const directories: string[] = [];
afterEach(() => {
  Object.defineProperty(process, 'pid', real.pid); Object.defineProperty(process, 'platform', real.platform);
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});
const primary = () => {
  Object.defineProperty(process, 'pid', { value: 1, configurable: true });
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
};
function temporary() { const path = mkdtempSync(join(tmpdir(), 'evumi-identity-')); directories.push(path); return path; }
/** One process claims a directory once, so each simulated boot reaches the same volume by a new path. */
function volume() { const path = join(temporary(), 'data', '.app-ownership'); mkdirSync(path, { recursive: true }); return path; }
const env = (directory: string, instance = 'instance-one') => ({ BERTH_INSTANCE_STATE_DIR: directory, BERTH_INSTANCE_ID: instance });
const boot = (owners: string, values: Record<string, string>) => {
  // A fresh module instance is a fresh process as far as the claim set is concerned.
  const script = `Object.defineProperty(process,'pid',{value:1});Object.defineProperty(process,'platform',{value:'linux'});` +
    `const {restartOwner}=await import(${JSON.stringify(join(import.meta.dir, 'restart-owner.ts'))});console.log(JSON.stringify(restartOwner(${JSON.stringify(owners)})))`;
  const result = Bun.spawnSync(['bun', '-e', script], { env: { PATH: process.env.PATH!, ...values } });
  if (!result.success) throw new Error(result.stderr.toString());
  return JSON.parse(result.stdout.toString()) as ReturnType<typeof restartOwner>;
};

test('the platform directory restores the identity after the root filesystem is rebuilt', () => {
  const owners = volume(), state = temporary();
  const first = boot(owners, { ...env(state), HOME: temporary() });
  expect(first).toMatchObject({ canRecover: true, source: 'created', store: 'platform', others: false });
  expect(boot(owners, { ...env(state), HOME: temporary() })).toEqual({ ...first, source: 'restored' });
});

test('without a platform the writable layer still carries the identity, and losing it loses the identity', () => {
  const owners = volume(), home = temporary();
  const first = boot(owners, { HOME: home });
  expect(first).toMatchObject({ source: 'created', store: 'writable-layer' });
  expect(boot(owners, { HOME: home })).toEqual({ ...first, source: 'restored' });
  const reset = boot(owners, { HOME: temporary() });
  expect(reset.source).toBe('created'); expect(reset.id).not.toBe(first.id);
});

test('a store reused under another instance ID never yields the earlier identity', () => {
  const owners = volume(), state = temporary();
  const first = boot(owners, { ...env(state), HOME: temporary() });
  const second = boot(owners, { ...env(state, 'instance-two'), HOME: temporary() });
  expect(second).toMatchObject({ source: 'created', others: true });
  expect(second.id).not.toBe(first.id);
});

test('a process that is not the container main process can never recover', () => {
  const state = temporary();
  expect(restartOwner(volume(), env(state))).toMatchObject({ canRecover: false, source: 'ephemeral', store: 'none' });
});

test('a state directory that could be shared is refused', () => {
  primary();
  const owners = volume(), data = join(owners, '..');
  mkdirSync(join(data, 'instance'));
  expect(() => restartOwner(owners, env(join(data, 'instance')))).toThrow('separate from the data volume');
  expect(() => restartOwner(owners, env(join(data, '..')))).toThrow('separate from the data volume');
  const open = temporary(); chmodSync(open, 0o777);
  expect(() => restartOwner(owners, env(open))).toThrow('world-writable');
  const link = join(temporary(), 'link'); symlinkSync(temporary(), link);
  expect(() => restartOwner(owners, env(link))).toThrow('real directory');
  expect(() => restartOwner(owners, env(join(homedir(), 'evumi-does-not-exist')))).toThrow('ENOENT');
});

test('a state directory needs an absolute path and an instance ID', () => {
  expect(instanceState({})).toBeUndefined();
  expect(() => instanceState({ BERTH_INSTANCE_STATE_DIR: '/run/state' })).toThrow('BERTH_INSTANCE_ID');
  expect(() => instanceState({ BERTH_INSTANCE_STATE_DIR: '/run/state', BERTH_INSTANCE_ID: 'app' })).toThrow('BERTH_INSTANCE_ID');
  expect(() => instanceState(env('relative'))).toThrow('absolute path');
  expect(instanceState({ EVUMI_INSTANCE_STATE_DIR: '/run/state', EVUMI_INSTANCE_ID: '01jbx7k-abcdef' })).toEqual({ directory: '/run/state', instance: '01jbx7k-abcdef' });
});
