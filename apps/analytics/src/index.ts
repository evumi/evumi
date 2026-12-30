import { config } from '@evumi/shared';
import { serverIdleTimeoutSeconds } from '@evumi/shared/http-server';
import { createAnalyticsRuntime } from './runtime';
import { join } from 'node:path';
import { exitOnSignal, settleOrAbort, shutdownGraceMs } from '@evumi/shared/shutdown';
import { advertiseHost, advertisePort, writerModeError } from '@evumi/shared/host-platform';
const cfg = config();
const idleTimeout = serverIdleTimeoutSeconds();
const graceMs = shutdownGraceMs();
const { storageCutoverFromEnv } = await import('@evumi/shared/storage-cutover');
const cutover = storageCutoverFromEnv('analytics');
// Running another mode than the platform deployed would let two instances write the database.
const writerError = writerModeError();
if (writerError) throw new Error(writerError);
if (process.env.EVUMI_OWNERSHIP === 'redis') {
  // Multi-node mode: team databases live in object storage and the lease holder is their only writer.
  if (process.env.DUCKDB_STORAGE !== 's3') throw new Error('EVUMI_OWNERSHIP=redis requires DUCKDB_STORAGE=s3; local DuckDB files cannot move between nodes');
  if (process.env.EVUMI_MIGRATION_MODE) throw new Error('Run native migration with a single analytics instance, not under EVUMI_OWNERSHIP=redis');
  const [{ serveWithLease }, { redis }] = await Promise.all([import('@evumi/shared/lease'), import('@evumi/queue')]);
  const leaseRedis = redis(cfg.redisUrl);
  const deployment = serveWithLease({
    redis: leaseRedis, name: 'analytics', port: cfg.analyticsPort, hostname: process.env.BIND_HOST || '0.0.0.0',
    secret: cfg.internalSecret, idleTimeout, compatibility: process.env.EVUMI_HANDOFF_COMPATIBILITY || '',
    advertiseHost: advertiseHost(), advertisePort: advertisePort(),
    canAcquire: cutover ? () => cutover.canAcquire() : undefined,
    initialAdmission: cutover ? () => cutover.claimInitial() : undefined,
  }, () => {
    const runtime = createAnalyticsRuntime(cfg);
    let holds: () => boolean = () => false;
    return { ...runtime, prepare(_generation, check) { holds = check; }, open: () => runtime.open(holds) };
  });
  let stopping: Promise<void> | undefined;
  const stop = () => stopping ??= deployment.close().catch(() => { process.exitCode = 1; }).finally(() => leaseRedis.disconnect());
  process.on('SIGTERM', () => { void stop(); });
  process.on('SIGINT', () => { void stop(); });
  console.log(`Evumi analytics listening on ${cfg.analyticsPort} (Redis lease)`);
} else if (process.env.EVUMI_HANDOFF === '1') {
  const { serveWithHandoff } = await import('@evumi/shared/handoff');
  const deployment = serveWithHandoff({
    directory: join(cfg.dataDir, '.analytics-ownership'), port: cfg.analyticsPort,
    hostname: process.env.BIND_HOST || '127.0.0.1', secret: cfg.internalSecret,
    idleTimeout, compatibility: process.env.EVUMI_HANDOFF_COMPATIBILITY || '',
    advertiseHost: advertiseHost(), advertisePort: advertisePort(),
    cutover: cutover?.source(process.env.EVUMI_MIGRATION_SECRET || ''),
    bootstrap: process.env.EVUMI_HANDOFF_BOOTSTRAP === '1', shutdownGraceMs: graceMs,
  }, () => createAnalyticsRuntime(cfg));
  exitOnSignal('Evumi analytics', () => deployment.close());
  void deployment.ready.then(() => console.log('Evumi analytics handoff ready'), async () => {
    console.error('Evumi analytics handoff failed; exiting so the container can restart');
    // An owner may still be handing over to this instance: give that back before leaving.
    await deployment.close().catch(() => {});
    process.exit(1);
  });
} else {
  const runtime = createAnalyticsRuntime(cfg);
  await runtime.open();
  const server = Bun.serve({ port: cfg.analyticsPort, hostname: process.env.BIND_HOST || '127.0.0.1', idleTimeout, fetch: request => runtime.fetch(request) });
  console.log(`Evumi analytics listening on ${cfg.analyticsPort}`);
  exitOnSignal('Evumi analytics', async () => {
    // Requests and queues share one limit; the database closes whatever they do.
    const signal = AbortSignal.timeout(graceMs * 0.6);
    await settleOrAbort(server.stop(), () => { void server.stop(true); }, signal);
    await runtime.close(signal);
  });
}
