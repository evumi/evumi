/**
 * Fault injection against the real app and analytics entrypoints, with a private Redis and
 * temporary volumes. Containers are SIMULATED (see tests/fixtures/single-writer/pid1.ts): PID 1 is
 * faked and a "rebuilt root filesystem" is an emptied home directory. Real containers, including
 * runsc, are covered by tests/integration/restart-owner.py and single-writer-containers.py.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createFixture, eventually, freePort, root } from '../fixtures/single-writer/harness';

const suite = describe.skipIf(!Bun.which('redis-server') || !Bun.which('redis-cli'));
const open: Awaited<ReturnType<typeof createFixture>>[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
async function installation() {
  const f = await createFixture(); open.push(f);
  await f.startRedis();
  return { f, scope: await f.bootstrap() };
}
const services = ['analytics', 'app'] as const;
/** The record names a process that is gone; only its own container may take it back. */
const blocked = (log: string) => log.match(/reason=([a-z-]+) phase=/g)?.at(-1);

suite('single writer recovery', () => {
  for (const fault of ['none', 'killed', 'partitioned'] as const) {
    test(`SIGTERM with Redis ${fault === 'none' ? 'healthy' : fault} exits inside Docker's grace period and keeps accepted events`, async () => {
      const { f, scope } = await installation();
      const containers = { analytics: f.container(), app: f.container() };
      let analytics = f.start('analytics', containers.analytics), app = f.start('app', containers.app);
      await Promise.all([f.ready(analytics), f.ready(app)]);
      let accepted = 0;
      for (let i = 0; i < 5; i++) if (await f.event(app) === 202) accepted++;
      expect(accepted).toBe(5);
      if (fault === 'killed') await f.killRedis();
      if (fault === 'partitioned') f.partitionRedis();
      // With Redis gone an event must be refused, not acknowledged and lost.
      if (fault === 'killed') expect(await f.event(app)).not.toBe(202);
      const stopped = await Promise.all([f.stop(analytics), f.stop(app)]);
      for (const result of stopped) expect(result).toMatchObject({ killed: false, code: 0 });
      for (const service of services) expect(f.record(service).phase).toBe('vacant');
      if (fault === 'killed') await f.startRedis();
      if (fault === 'partitioned') f.healRedis();
      // Even a runtime that forgets the identity starts normally from a vacant record.
      for (const service of services) f.resetRootFilesystem(containers[service]);
      analytics = f.start('analytics', containers.analytics); app = f.start('app', containers.app);
      await Promise.all([f.ready(analytics), f.ready(app)]);
      await eventually(async () => await f.events(analytics, scope) === accepted, 'accepted events readable', 120_000);
      expect(await f.event(app)).toBe(202);
      await eventually(async () => await f.events(analytics, scope) === accepted + 1, 'new event readable', 45_000);
    }, 200_000);
  }

  test('SIGKILL, also after draining began, recovers in the same container with the platform directory', async () => {
    const { f, scope } = await installation();
    const containers = { analytics: f.container({ platform: true }), app: f.container({ platform: true }) };
    let accepted = 0;
    for (let round = 0; round < 3; round++) {
      const analytics = f.start('analytics', containers.analytics), app = f.start('app', containers.app);
      await Promise.all([f.ready(analytics), f.ready(app)]);
      if (await f.event(app) === 202) accepted++;
      await eventually(async () => await f.events(analytics, scope) === accepted, `event ${round} readable`, 45_000);
      if (round === 1) {
        // Hold the shutdown in `draining`, then kill it there.
        f.partitionRedis(); analytics.proc.kill('SIGTERM'); app.proc.kill('SIGTERM');
        await eventually(() => services.every(service => f.record(service).phase === 'draining'), 'both draining');
      }
      await Promise.all([f.crash(analytics), f.crash(app)]);
      f.healRedis();
      for (const service of services) {
        expect(f.record(service).phase).toBe(round === 1 ? 'draining' : 'active');
        f.resetRootFilesystem(containers[service]);
      }
      if (round) expect(analytics.log() + app.log()).toContain('recovered ownership');
    }
    const analytics = f.start('analytics', containers.analytics), app = f.start('app', containers.app);
    await Promise.all([f.ready(analytics), f.ready(app)]);
    expect(await f.events(analytics, scope)).toBe(accepted); expect(accepted).toBe(3);
  }, 120_000);

  test('without the platform directory a rebuilt root filesystem is refused, then recovered offline', async () => {
    const { f, scope } = await installation();
    const containers = { analytics: f.container(), app: f.container() };
    const first = { analytics: f.start('analytics', containers.analytics), app: f.start('app', containers.app) };
    await Promise.all(services.map(service => f.ready(first[service])));
    expect(await f.event(first.app)).toBe(202);
    await eventually(async () => await f.events(first.analytics, scope) === 1, 'event readable');
    await Promise.all(services.map(service => f.crash(first[service])));
    const stranded = { analytics: f.record('analytics'), app: f.record('app') };
    for (const service of services) f.resetRootFilesystem(containers[service]);
    const second = { analytics: f.start('analytics', containers.analytics), app: f.start('app', containers.app) };
    await Promise.all(services.map(async service => {
      await eventually(() => second[service].log().includes('waiting for ownership'), `${service} explains itself`);
      expect(blocked(second[service].log())).toBe('reason=identity-missing phase=');
      expect((await fetch(second[service].url + '/_evumi/ready')).status).toBe(503);
      expect(f.record(service)).toEqual(stranded[service]);
      await f.crash(second[service]);
    }));
    const tool = (...args: string[]) => { const run = Bun.spawnSync(['bun', 'run', 'scripts/ownership.ts', ...args], { cwd: root, env: f.env }); return { ok: run.success, out: run.stdout.toString() + run.stderr.toString() }; };
    for (const service of services) {
      const directory = ['--directory', f.ownership(service)], backup = ['--backup', join(f.dir, `backup-${service}`)];
      const seen = JSON.parse(tool('inspect', ...directory).out);
      expect(tool('backup', ...directory, ...backup).ok).toBeTrue();
      const expected = ['--expect-generation', String(seen.generation), '--expect-phase', seen.phase, '--expect-owner', seen.owner];
      expect(tool('recover', ...directory, ...backup, ...expected, '--apply').out).toContain('every writer');
      const run = tool('recover', ...directory, ...backup, ...expected, '--writers-stopped', '--apply');
      expect(run.out).toContain('"applied": true');
      expect(f.record(service)).toEqual({ protocol: 1, generation: seen.generation + 1, phase: 'vacant', owner: null });
    }
    const third = { analytics: f.start('analytics', containers.analytics), app: f.start('app', containers.app) };
    await Promise.all(services.map(service => f.ready(third[service])));
    expect(await f.events(third.analytics, scope)).toBe(1);
    expect(await f.event(third.app)).toBe(202);
    await eventually(async () => await f.events(third.analytics, scope) === 2, 'new event readable');
  }, 120_000);

  for (const service of services) {
    test(`${service}: a paused owner keeps its record; contender, revival and rollback never overlap writers`, async () => {
      const { f } = await installation();
      const old = f.container({ platform: true }), other = f.container({ platform: true });
      const first = f.start(service, old); await f.ready(first);
      const before = f.record(service);
      first.proc.kill('SIGSTOP');
      const contender = f.start(service, other, { port: await freePort() });
      await eventually(() => contender.log().includes('waiting for ownership'), 'contender explains itself');
      expect(f.record(service)).toEqual(before);
      // The old instance comes back: the contender's pending offer becomes an ordinary handoff.
      first.proc.kill('SIGCONT');
      await f.ready(contender);
      await eventually(() => f.record(service).phase === 'active' && f.record(service).owner.id !== before.owner.id, 'handed over');
      expect(first.log()).toContain('released ownership');
      // Rollback: stopping the new version returns the database to the old one.
      expect(await f.stop(contender)).toMatchObject({ killed: false, code: 0 });
      expect(f.record(service)).toMatchObject({ phase: 'active', owner: { id: before.owner.id } });
      await f.ready(first);
    }, 60_000);
  }

  test('a revived owner does not hand its database to a contender that died waiting', async () => {
    const { f } = await installation();
    const first = f.start('analytics', f.container({ platform: true })); await f.ready(first);
    const before = f.record('analytics');
    first.proc.kill('SIGSTOP');
    const contender = f.start('analytics', f.container({ platform: true }), { port: await freePort() });
    await eventually(() => contender.log().includes('waiting for ownership'), 'contender is waiting');
    await f.crash(contender); first.proc.kill('SIGCONT'); await Bun.sleep(3000);
    expect(f.record('analytics')).toEqual(before);
    await f.ready(first);
  }, 60_000);

  test('a leftover lock is refused with its own reason', async () => {
    const { f } = await installation();
    const container = f.container({ platform: true });
    const first = f.start('analytics', container); await f.ready(first); await f.crash(first);
    const lock = join(f.ownership('analytics'), 'mutation.lock'), before = f.record('analytics');
    mkdirSync(lock);
    const second = f.start('analytics', container);
    expect(await second.exited).toBe(1);
    expect(second.log()).toContain('reason=record-locked');
    expect(existsSync(lock)).toBeTrue(); expect(f.record('analytics')).toEqual(before);
  }, 60_000);

  test('Redis missing at startup fails the app clearly and strands nothing', async () => {
    const { f } = await installation();
    const container = f.container();
    await f.killRedis();
    const first = f.start('app', container);
    expect(await first.exited).toBe(1);
    expect(first.log()).toContain('reason=queue-open-failed');
    expect(f.record('app').phase).toBe('vacant');
    await f.startRedis(); f.resetRootFilesystem(container);
    const second = f.start('app', container); await f.ready(second);
    expect(await f.event(second)).toBe(202);
  }, 60_000);

  test('logs carry no credentials, addresses or owner identities', async () => {
    const { f } = await installation();
    const container = f.container({ platform: true });
    const first = f.start('analytics', container); await f.ready(first);
    const { owner } = f.record('analytics'); await f.crash(first);
    const second = f.start('analytics', container); await f.ready(second); await f.stop(second);
    const log = first.log() + second.log();
    for (const value of [owner.id, f.env.INTERNAL_API_SECRET!, f.env.BETTER_AUTH_SECRET!, 'fault.evumi.test', container.instance!]) expect(log).not.toContain(value);
    expect(readFileSync(join(f.ownership('analytics'), 'ownership.json'), 'utf8')).not.toContain(f.env.INTERNAL_API_SECRET!);
  }, 60_000);
});
