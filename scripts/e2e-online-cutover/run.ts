/** Disposable local-stack rehearsal of the first volume-to-S3 cutover under offered traffic. */
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareStorageMigration, runStorageCutover, type StorageMigrationConfig } from '../storage-cutover';

const prefix = `evumi-cutover-${crypto.randomUUID().slice(0, 8)}`;
const root = mkdtempSync(join(tmpdir(), prefix));
chmodSync(root, 0o700);
const internal = crypto.randomUUID(), migration = crypto.randomUUID(), origin = crypto.randomUUID();
const access = 'fixture-' + crypto.randomUUID(), secret = crypto.randomUUID();
const id = crypto.randomUUID(), bucket = 'cutover-fixture';
const baseImage = process.env.EVUMI_CUTOVER_TEST_IMAGE || 'evumi:online-cutover-test';
const objectImage = process.env.EVUMI_CUTOVER_OBJECT_IMAGE || 'evumi:online-cutover-object-test';
const containers: string[] = [], volumes: string[] = [];
const ports = { sourceApp: 19787, sourceAnalytics: 19788, receiver: 19798, targetApp: 19797, targetAnalytics: 19808 };
const log = (stage: string, details = {}) => console.log(JSON.stringify({ stage, ...details }));
async function docker(args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(['docker', ...args], { env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code) throw new Error(`Docker ${args[0]} failed (${code}): ${stderr.slice(-2000)}`);
  return (args[0] === 'logs' ? stdout + stderr : stdout).trim();
}
async function until(label: string, operation: () => Promise<boolean>, timeout = 90_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try { if (await operation()) return; } catch { /* startup is retried before traffic is sent */ }
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
const s3 = {
  EVUMI_S3_BUCKET: bucket, EVUMI_S3_PREFIX: 'installation', EVUMI_S3_ENDPOINT: 'storage:9000',
  EVUMI_S3_REGION: 'us-east-1', EVUMI_S3_USE_SSL: 'false',
  BERTH_S3_BUCKET: bucket, BERTH_S3_ACCESS_KEY_ID: access, BERTH_S3_SECRET_ACCESS_KEY: secret,
};
const common = {
  ...s3, BIND_HOST: '0.0.0.0', PORT: '8797', EVUMI_INTERNAL_PORT: '8787', ANALYTICS_PORT: '8788',
  REDIS_URL: 'redis://redis:6379/0', SQLITE_PATH: '/data/control/control.sqlite', ANALYTICS_DATA_DIR: '/data/analytics',
  IMPORTS_DATA_DIR: '/data/imports', BETTER_AUTH_SECRET: crypto.randomUUID(), INTERNAL_API_SECRET: internal,
  EVUMI_HANDOFF_COMPATIBILITY: 'online-cutover-fixture', EVUMI_ORIGIN_SECRET: origin, TRUST_PROXY: 'true',
  APP_URL: `http://127.0.0.1:${ports.sourceApp}`, EVUMI_CUTOVER_ID: id, EVUMI_MIGRATION_SECRET: migration,
  ANALYTICS_URL: 'http://source-analytics:8788', DUCKDB_MEMORY_LIMIT: '128MB', DUCKDB_THREADS: '1',
};
const object = {
  DUCKDB_STORAGE: 's3', DUCKDB_S3_BUCKET: bucket, DUCKDB_S3_PREFIX: 'analytics', DUCKDB_S3_ENDPOINT: 'storage:9000',
  DUCKDB_S3_REGION: 'us-east-1', DUCKDB_S3_USE_SSL: 'false',
};
async function start(name: string, image: string, env: Record<string, string>, args: string[] = [], port?: [number, number], volume?: [string, string]) {
  const full = `${prefix}-${name}`, path = join(root, name + '.env');
  writeFileSync(path, Object.entries(env).map(([key, value]) => `${key}=${value}`).join('\n'), { mode: 0o600 });
  if (volume) { volume = [`${prefix}-${volume[0]}`, volume[1]]; volumes.push(volume[0]); }
  await docker(['run', '-d', '--name', full, '--network', prefix, '--network-alias', name, '--stop-timeout', '60',
    '--env-file', path, ...(port ? ['-p', `127.0.0.1:${port[0]}:${port[1]}`] : []),
    ...(volume ? ['-v', `${volume[0]}:${volume[1]}`] : []), image, ...args]);
  containers.push(full);
  return full;
}
const url = (port: number, path = '') => `http://127.0.0.1:${port}${path}`;
const ready = (port: number) => until('ready ' + port, async () => (await fetch(url(port, '/_evumi/ready'))).ok);
async function owner(port: number) {
  const response = await fetch(url(port, '/_evumi/owner'), { headers: { 'x-evumi-handoff-auth': internal } });
  assert.equal(response.status, 200);
  const { id, url: address, compatibility } = await response.json();
  return { id, url: address, compatibility };
}
const metrics = { accepted: 0, failed: [] as number[], maxRequestMs: 0, controlKept: false, tables: 0, cutoverMs: 0 };
let running = true;
const pending = new Set<Promise<void>>();
let sender: ReturnType<typeof setInterval> | undefined;
let sourceApp = '', sourceAnalytics = '';
try {
  await docker(['network', 'create', prefix]);
  await start('storage', 'ghcr.io/virgoone/vaults3@sha256:a6316b9b415c6e037b6b00982c4dbd767e4cce11f367d2f1b9b498c923ed6075', {
    VAULTS3_ACCESS_KEY: access, VAULTS3_SECRET_KEY: secret, VAULTS3_DATA_DIR: '/data', VAULTS3_METADATA_DIR: '/metadata',
  });
  await start('redis', 'redis:7-alpine', {}, ['redis-server', '--appendonly', 'yes']);
  const awsEnv = join(root, 'aws.env');
  writeFileSync(awsEnv, `AWS_ACCESS_KEY_ID=${access}\nAWS_SECRET_ACCESS_KEY=${secret}\nAWS_DEFAULT_REGION=us-east-1\n`, { mode: 0o600 });
  await until('S3 bucket', async () => {
    await docker(['run', '--rm', '--network', prefix, '--env-file', awsEnv, 'amazon/aws-cli:2.27.50', '--endpoint-url', 'http://storage:9000', 's3', 'mb', `s3://${bucket}`]);
    return true;
  });
  sourceAnalytics = await start('source-analytics', baseImage, {
    ...common, EVUMI_HANDOFF: '1', EVUMI_HANDOFF_BOOTSTRAP: '1', EVUMI_MIGRATION_MODE: 'source', DUCKDB_STORAGE: 'local', DUCKDB_WRITER: 'handoff-v1',
  }, ['bun', '--smol', 'run', 'apps/analytics/src/index.ts'], [ports.sourceAnalytics, 8788], ['analytics', '/data/analytics']);
  sourceApp = await start('source-app', baseImage, { ...common, EVUMI_HANDOFF: '1', EVUMI_HANDOFF_BOOTSTRAP: '1' },
    ['bun', 'run', 'scripts/berth-gateway.ts'], [ports.sourceApp, 8797], ['control', '/data/control']);
  await Promise.all([ready(ports.sourceApp), ready(ports.sourceAnalytics)]);
  const boot = await docker(['exec', '-e', 'BOOTSTRAP_EMAIL', '-e', 'BOOTSTRAP_PASSWORD', '-e', 'BOOTSTRAP_DOMAIN', '-e', 'BOOTSTRAP_TIMEZONE',
    sourceApp, 'bun', 'run', 'scripts/bootstrap.ts'], {
    BOOTSTRAP_EMAIL: 'cutover@example.test', BOOTSTRAP_PASSWORD: crypto.randomUUID(), BOOTSTRAP_DOMAIN: 'cutover.example.test', BOOTSTRAP_TIMEZONE: 'UTC',
  });
  const { teamId, site } = JSON.parse(boot.split('\n').at(-1)!);
  const marker = crypto.randomUUID();
  const sqlScript = `import {Database} from 'bun:sqlite'; const db=new Database(process.env.SQLITE_PATH); db.query('UPDATE teams SET name=? WHERE id=?').run(${JSON.stringify(marker)},${JSON.stringify(teamId)}); db.close();`;
  await docker(['exec', sourceApp, 'bun', '-e', sqlScript]);
  async function sendEvent(port = ports.sourceApp) {
    if (!running) return;
    const started = performance.now();
    try {
      const response = await fetch(url(port, '/api/event'), {
        method: 'POST', headers: { 'content-type': 'text/plain', 'x-evumi-gateway': origin, 'x-evumi-client-ip': '198.51.100.15',
          'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36' },
        body: JSON.stringify({ n: 'pageview', u: 'https://cutover.example.test/migration', d: 'cutover.example.test', evumi_event_id: crypto.randomUUID(), evumi_qt: 0 }),
        signal: AbortSignal.timeout(60_000),
      });
      await response.text();
      if (response.status === 202) metrics.accepted++; else metrics.failed.push(response.status);
    } catch { metrics.failed.push(0); }
    metrics.maxRequestMs = Math.max(metrics.maxRequestMs, performance.now() - started);
  }
  sender = setInterval(() => { const task = sendEvent().finally(() => pending.delete(task)); pending.add(task); }, 100);
  await Bun.sleep(2000);
  log('source_serving', { accepted: metrics.accepted });
  const receiver = await start('receiver', objectImage, { ...common, ...object, EVUMI_MIGRATION_MODE: 'receiver' },
    ['bun', '--smol', 'run', 'apps/analytics/src/index.ts'], [ports.receiver, 8788]);
  await until('receiver', async () => {
    const response = await fetch(url(ports.receiver, '/health'), { headers: { authorization: `Bearer ${internal}` } });
    return response.ok;
  });
  const cutoff = new Date(); cutoff.setUTCHours(0, 0, 0, 0);
  const controlPeer = (port: number) => ({ url: url(port) + '/', internalSecret: internal, migrationSecret: migration });
  const workflow: StorageMigrationConfig = { id, cutoffUtc: cutoff.toISOString(), receiverContainer: receiver,
    sourceApp: controlPeer(ports.sourceApp), sourceAnalytics: controlPeer(ports.sourceAnalytics),
    receiver: { url: url(ports.receiver, '/migration'), internalSecret: internal, migrationSecret: migration },
    targetApp: controlPeer(ports.targetApp), targetAnalytics: controlPeer(ports.targetAnalytics) };
  let receipt = await prepareStorageMigration(workflow);
  const targetAnalytics = await start('target-analytics', objectImage, { ...common, ...object, EVUMI_OWNERSHIP: 'redis', DUCKDB_WRITER: 'lease-v1' },
    ['bun', '--smol', 'run', 'apps/analytics/src/index.ts'], [ports.targetAnalytics, 8788]);
  const targetApp = await start('target-app', baseImage, { ...common, EVUMI_OWNERSHIP: 'redis', ANALYTICS_URL: 'http://target-analytics:8788' },
    ['bun', 'run', 'scripts/berth-gateway.ts'], [ports.targetApp, 8797]);
  await until('gated targets', async () => { await owner(ports.targetApp); await owner(ports.targetAnalytics); return true; });
  const started = performance.now();
  receipt = await runStorageCutover(workflow, receipt, value => writeFileSync(join(root, 'receipt.json'), JSON.stringify(value), { mode: 0o600 }));
  metrics.tables = Object.values(receipt.verified!).reduce((total, proof) => total + Object.keys(proof.tables).length, 0);
  await Promise.all([ready(ports.targetAnalytics), ready(ports.targetApp)]);
  metrics.cutoverMs = performance.now() - started;
  for (const [container, component] of [[targetApp, 'app'], [targetAnalytics, 'analytics']]) {
    const claimed = await docker(['exec', container!, 'bun', '-e', `import {storageCutoverFromEnv} from '@evumi/shared/storage-cutover'; console.log(await storageCutoverFromEnv('${component}').claimInitial());`]);
    assert.equal(claimed, 'false', 'Initial admission must never be reusable after takeover');
  }
  log('targets_serving', metrics);
  await start('target-app-replica', baseImage, { ...common, EVUMI_OWNERSHIP: 'redis', ANALYTICS_URL: 'http://target-analytics:8788' },
    ['bun', 'run', 'scripts/berth-gateway.ts'], [19817, 8797]);
  await ready(19817);
  for (let i = 0; i < 20; i++) await sendEvent(19817);
  log('replica_intake_verified', { events: 20 });
  await Bun.sleep(5000);
  running = false; clearInterval(sender); await Promise.all(pending);
  const actualName = await docker(['exec', targetApp, 'bun', '-e', `import {Database} from 'bun:sqlite';const db=new Database(process.env.SQLITE_PATH,{readonly:true});console.log(db.query('SELECT name FROM teams WHERE id=?').get(${JSON.stringify(teamId)}).name);db.close();`]);
  metrics.controlKept = actualName === marker;
  const query = { teamId, siteId: site.id, start: Date.now() - 86400000, end: Date.now() + 60000, timezone: 'UTC' };
  let counted = 0;
  await until('all accepted events', async () => {
    const response = await fetch(url(ports.targetAnalytics, '/overview-totals'), { method: 'POST', headers: { authorization: `Bearer ${internal}`, 'content-type': 'application/json' }, body: JSON.stringify(query) });
    if (!response.ok) return false;
    counted = (await response.json()).pageviews;
    return counted === metrics.accepted;
  });
  assert.deepEqual(metrics.failed, [], 'Continuous offered traffic must not receive failures');
  assert.ok(metrics.controlKept, 'Control database must preserve its latest committed data');
  await docker(['restart', sourceApp, sourceAnalytics]);
  await Promise.all([ready(ports.sourceApp), ready(ports.sourceAnalytics)]);
  log('passed', { ...metrics, counted, sourceRestartForwarded: true });
} finally {
  running = false; if (sender) clearInterval(sender); await Promise.allSettled(pending);
  writeFileSync(join(root, 'result.json'), JSON.stringify(metrics, null, 2));
  for (const name of containers) {
    const logs = await docker(['logs', name]).catch(() => 'unavailable');
    writeFileSync(join(root, name + '.log'), logs, { mode: 0o600 });
  }
  if (!process.argv.includes('--keep')) {
    for (const name of containers.reverse()) await docker(['rm', '-f', name]).catch(() => {});
    for (const name of volumes) await docker(['volume', 'rm', name]).catch(() => {});
    await docker(['network', 'rm', prefix]).catch(() => {});
  }
  log('artifacts', { root });
}
