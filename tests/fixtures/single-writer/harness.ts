/**
 * Real app and analytics entrypoints as local processes, one private Redis, temporary volumes.
 * A "container" here is a private home directory (its writable layer) plus an optional platform
 * state directory. PID 1 and container boundaries are simulated; see pid1.ts.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const root = resolve(import.meta.dir, '../../..');
export type Service = 'app' | 'analytics';
export type Container = { name: string; home: string; state?: string; instance?: string };
export type Running = { proc: ReturnType<typeof Bun.spawn>; log: () => string; url: string; exited: Promise<number> };

export function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer().once('error', fail);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address() as { port: number }; server.close(() => done(port)); });
  });
}
export async function eventually<T>(probe: () => T | Promise<T>, label: string, timeout = 30_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeout;
  let last: unknown;
  while (Date.now() < deadline) {
    try { const value = await probe(); if (value) return value; } catch (error) { last = error; }
    await Bun.sleep(50);
  }
  throw new Error(`Timed out: ${label}${last ? ` (${last})` : ''}`);
}

export async function createFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'evumi-single-writer-'));
  const volumes = { control: join(dir, 'control'), analytics: join(dir, 'analytics'), imports: join(dir, 'imports'), redis: join(dir, 'redis') };
  for (const path of Object.values(volumes)) mkdirSync(path);
  const ports = { redis: await freePort(), app: await freePort(), analytics: await freePort() };
  const secret = () => crypto.randomUUID() + crypto.randomUUID();
  const { PATH, TMPDIR } = process.env;
  const base: Record<string, string> = {
    PATH: PATH!, ...(TMPDIR ? { TMPDIR } : {}), NODE_ENV: 'production', NO_PROXY: '*', BIND_HOST: '127.0.0.1',
    APP_URL: `http://localhost:${ports.app}`, REDIS_URL: `redis://127.0.0.1:${ports.redis}/0`,
    ANALYTICS_URL: `http://127.0.0.1:${ports.analytics}`, SQLITE_PATH: join(volumes.control, 'control.sqlite'),
    ANALYTICS_DATA_DIR: volumes.analytics, IMPORTS_DATA_DIR: volumes.imports,
    BETTER_AUTH_SECRET: secret(), INTERNAL_API_SECRET: secret(), TOKEN_ENCRYPTION_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64'),
    EVUMI_HANDOFF: '1', EVUMI_HANDOFF_BOOTSTRAP: '1', EVUMI_HANDOFF_HOST: '127.0.0.1', EVUMI_HANDOFF_COMPATIBILITY: 'fault-fixture-v1',
    DUCKDB_MEMORY_LIMIT: '256MB', DUCKDB_THREADS: '1', INTAKE_DIAGNOSTICS: 'errors',
  };
  const processes: ReturnType<typeof Bun.spawn>[] = [];
  let redis: ReturnType<typeof Bun.spawn> | undefined;
  let containers = 0;
  const spawn = (command: string[], env: Record<string, string>) => {
    const file = join(dir, `log-${processes.length}`);
    const proc = Bun.spawn(command, { cwd: root, env, stdin: 'ignore', stdout: Bun.file(file), stderr: Bun.file(file + '.err') });
    processes.push(proc);
    const read = (path: string) => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };
    return { proc, log: () => read(file) + read(file + '.err'), exited: proc.exited };
  };
  const fixture = {
    dir, volumes, ports, env: base,
    ownership: (service: Service) => join(service === 'app' ? volumes.control : volumes.analytics, `.${service}-ownership`),
    record: (service: Service) => JSON.parse(readFileSync(join(fixture.ownership(service), 'ownership.json'), 'utf8')),
    async startRedis() {
      redis = spawn(['redis-server', '--port', String(ports.redis), '--bind', '127.0.0.1', '--dir', volumes.redis,
        '--appendonly', 'yes', '--appendfsync', 'always', '--save', ''], { PATH: PATH! }).proc;
      await eventually(async () => (await Bun.$`redis-cli -p ${ports.redis} ping`.quiet().nothrow().text()).trim() === 'PONG', 'redis ready');
    },
    async killRedis() { redis?.kill('SIGKILL'); await redis?.exited; },
    /** Unanswered packets rather than refused connections: what a network partition looks like. */
    partitionRedis() { redis?.kill('SIGSTOP'); },
    healRedis() { redis?.kill('SIGCONT'); },
    /** `platform` gives the container the private per-container state directory a host platform provides. */
    container(options: { platform?: boolean } = {}): Container {
      const name = `c${++containers}`, home = join(dir, name);
      mkdirSync(home);
      if (!options.platform) return { name, home };
      const state = join(dir, name + '-state'); mkdirSync(state, { mode: 0o700 });
      return { name, home, state, instance: `instance-${name}` };
    },
    /** runsc keeps the root filesystem overlay with the sandbox: a restart loses the writable layer. */
    resetRootFilesystem(container: Container) { rmSync(container.home, { recursive: true }); mkdirSync(container.home); },
    start(service: Service, container: Container, options: { port?: number; env?: Record<string, string>; primary?: boolean } = {}): Running {
      const port = options.port ?? ports[service];
      const entry = service === 'app' ? 'apps/server/src/index.ts' : 'apps/analytics/src/index.ts';
      return { url: `http://127.0.0.1:${port}`, ...spawn(['bun', 'run', ...(options.primary === false ? [] : ['--preload', join(import.meta.dir, 'pid1.ts')]), entry], {
        ...base, HOME: container.home, [service === 'app' ? 'PORT' : 'ANALYTICS_PORT']: String(port),
        ...(container.state ? { BERTH_INSTANCE_STATE_DIR: container.state, BERTH_INSTANCE_ID: container.instance! } : {}), ...options.env,
      }) };
    },
    async ready(running: Running, timeout = 30_000) {
      await eventually(async () => {
        if (running.proc.exitCode !== null) throw new Error('exited: ' + running.log().slice(-1500));
        return (await fetch(running.url + '/_evumi/ready', { signal: AbortSignal.timeout(2000) })).ok;
      }, 'instance ready: ' + running.log().slice(-500), timeout);
    },
    /** docker stop: SIGTERM, then SIGKILL after the grace period. Exit code 137 when killed. */
    async stop(running: Running, graceMs = 10_000) {
      const started = Date.now();
      running.proc.kill('SIGTERM');
      const killed = await Promise.race([running.exited.then(() => false), Bun.sleep(graceMs).then(() => true)]);
      if (killed) running.proc.kill('SIGKILL');
      await running.exited;
      return { killed, code: killed ? 137 : running.proc.exitCode, ms: Date.now() - started };
    },
    async crash(running: Running) { running.proc.kill('SIGKILL'); await running.exited; },
    async bootstrap(domain = 'fault.evumi.test') {
      const result = await Bun.$`bun run scripts/bootstrap.ts`.cwd(root).quiet().env({ ...base, HOME: dir,
        BOOTSTRAP_EMAIL: 'owner@fault.evumi.test', BOOTSTRAP_PASSWORD: crypto.randomUUID(), BOOTSTRAP_DOMAIN: domain, BOOTSTRAP_TIMEZONE: 'UTC' }).text();
      return JSON.parse(result.trim().split('\n').at(-1)!) as { teamId: string; site: { id: string } };
    },
    event: (app: Running, domain = 'fault.evumi.test') => fetch(app.url + '/api/event', { method: 'POST', signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'text/plain', 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36' },
      body: JSON.stringify({ n: 'pageview', u: `https://${domain}/check`, d: domain }) }).then(async response => { await response.text(); return response.status; }),
    async events(analytics: Running, scope: { teamId: string; site: { id: string } }): Promise<number> {
      const response = await fetch(analytics.url + '/overview-totals', { method: 'POST', headers: { authorization: `Bearer ${base.INTERNAL_API_SECRET}`, 'content-type': 'application/json' },
        body: JSON.stringify({ teamId: scope.teamId, siteId: scope.site.id, start: Date.now() - 3600_000, end: Date.now() + 3600_000, timezone: 'UTC' }) });
      if (!response.ok) throw new Error(`report ${response.status}`);
      const body = await response.json();
      return Number(body.events ?? body.current?.events ?? body.totals?.events);
    },
    async close() {
      for (const proc of processes.reverse()) { if (proc.exitCode === null) { proc.kill('SIGCONT'); proc.kill('SIGKILL'); await proc.exited; } }
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return fixture;
}
