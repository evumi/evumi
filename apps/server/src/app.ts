import { config, normalizeDomain, serverIdleTimeoutSeconds } from "@evumi/shared";
import { advertiseHost, advertisePort } from "@evumi/shared/host-platform";
import { createApp } from "./server";
import { createRuntime } from "./runtime";
import { selfTrackingDomainFromEnv } from "./module/auth";
import { webModule } from "./module/web";
import { oidcConfigFromEnv } from "@evumi/shared/oidc";
import { aiConfigFromEnv } from "@evumi/shared/ai";
import { trustedProxiesFromEnv } from "./services/trusted-proxies";
import { abandonOn, exitOnSignal, settleOrAbort, shutdownGraceMs } from "@evumi/shared/shutdown";
import { openStage } from "@evumi/shared/runtime-cleanup";

const cfg = config();
// An invalid TRUSTED_PROXIES entry fails here, before any listener, in every deployment mode.
const trustedProxies = trustedProxiesFromEnv();
// Partial or invalid OIDC_* settings fail here too, before any listener.
oidcConfigFromEnv({ ALLOW_SIGNUP: cfg.allowSignup ? "true" : "false", ...process.env });
// Partial or invalid AI_* settings fail here too.
aiConfigFromEnv();
const idleTimeout = serverIdleTimeoutSeconds();
const graceMs = shutdownGraceMs();
if (
  cfg.appUrl.startsWith("https://") &&
  !trustedProxies &&
  !process.env.ORIGIN_SECRET?.trim() &&
  !process.env.EVUMI_ORIGIN_SECRET?.trim()
) {
  console.warn(
    "Security warning: APP_URL uses HTTPS without TRUSTED_PROXIES configured. Set TRUSTED_PROXIES behind a reverse proxy so forwarded client IP and geo headers are trusted only from your proxy.",
  );
}
const rawSelfTracking = process.env.SELF_TRACKING_DOMAIN?.trim();
const selfTrackingDomain = selfTrackingDomainFromEnv(rawSelfTracking);
const appHostname = normalizeDomain(new URL(cfg.appUrl).hostname);
if (rawSelfTracking && !selfTrackingDomain) {
  console.warn(
    `Self-tracking warning: SELF_TRACKING_DOMAIN is invalid and will be ignored. Set it to a single hostname such as ${appHostname}.`,
  );
} else if (selfTrackingDomain && selfTrackingDomain !== appHostname) {
  console.warn(
    `Self-tracking warning: SELF_TRACKING_DOMAIN (${selfTrackingDomain}) does not match APP_URL hostname (${appHostname}). Self-tracking will not run on ${cfg.appUrl} until they match.`,
  );
}
const { storageCutoverFromEnv } = await import('@evumi/shared/storage-cutover');
const cutover = storageCutoverFromEnv('app');
if (process.env.EVUMI_OWNERSHIP === 'redis') {
  // Multi-node mode: no shared volume. The lease picks the writer, Litestream carries SQLite.
  const [{ serveWithLease }, { objectStoreFromEnv }, { redis }, { ControlReplica }, { createIntakeRuntime, intakeRoute }, { fastPathname }] = await Promise.all([
    import('@evumi/shared/lease'), import('@evumi/shared/object-store'), import('@evumi/queue'),
    import('./storage/control-replica'), import('./intake'), import('./constants'),
  ]);
  const store = objectStoreFromEnv();
  if (!store) throw new Error('EVUMI_OWNERSHIP=redis requires EVUMI_S3_BUCKET for the control database replica');
  // No ephemeral /tmp cacheDirectory needed here: each multi-node pod serves assets directly from its image.
  const web = await webModule();
  const customPaths = {
    customEventPath: process.env.CUSTOM_EVENT_PATH ?? null,
    customScriptPath: process.env.CUSTOM_SCRIPT_PATH ?? null,
  };
  const leaseRedis = redis(cfg.redisUrl);
  let deployment: ReturnType<typeof serveWithLease> | undefined;
  let intakePeer: (request: Request) => string | undefined = () => undefined;
  const intake = createIntakeRuntime(cfg, request => intakePeer(request), () => deployment?.holder()?.url, () => deployment?.holder()?.generation);
  const intakePeers = new WeakMap<Request, string | undefined>();
  intakePeer = request => intakePeers.get(request);
  deployment = serveWithLease({
    redis: leaseRedis, name: 'app', port: cfg.port, hostname: process.env.BIND_HOST || '0.0.0.0', secret: cfg.internalSecret,
    idleTimeout, compatibility: process.env.EVUMI_HANDOFF_COMPATIBILITY || '', advertiseHost: advertiseHost(), advertisePort: advertisePort(),
    canAcquire: cutover ? () => cutover.canAcquire() : undefined,
    initialAdmission: cutover ? () => cutover.claimInitial() : undefined,
    local: {
      matches: request => intakeRoute(request.method, fastPathname(request.url), customPaths),
      fetch: (request, peer) => { intakePeers.set(request, peer); return intake.handler(request); },
      ready: async () => (await intake.handler(new Request('http://intake/_evumi/ready'))).ok,
    },
  }, () => {
    let generation = 0;
    let holds: () => boolean = () => false;
    let replica: InstanceType<typeof ControlReplica> | undefined;
    let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
    let app: { handle(request: Request): Promise<Response> } | undefined;
    const peers = new WeakMap<Request, string | undefined>();
    const close = async () => {
      // The database closes before Litestream takes its final sync.
      try { await runtime?.close(); } finally {
        runtime = undefined; app = undefined;
        const current = replica; replica = undefined;
        await current?.close();
      }
    };
    return {
      prepare(next, check) { generation = next; holds = check; },
      async open() {
        replica = new ControlReplica(store, cfg.sqlitePath, {
          bootstrap: process.env.EVUMI_LEASE_BOOTSTRAP === '1', binary: process.env.LITESTREAM_BIN,
        });
        await replica.open(generation, holds);
        runtime = await createRuntime(cfg);
        app = createApp({ ...runtime.services, getPeer: request => peers.get(request) }).use(web);
        // The full queue inspection stays a start condition; readiness probes only run health().
        await runtime.services.queue.health();
        await runtime.services.queue.status();
        // Workers write; a holding lost while opening must not start them.
        if (!holds()) throw new Error('Lease lost while opening');
        runtime.start();
      },
      fetch(request, peer) { peers.set(request, peer); return app!.handle(request); },
      close,
    };
  });
  let stopping: Promise<void> | undefined;
  const stop = () => stopping ??= (async () => {
    try { await deployment!.close(); } finally { await intake.close().catch(() => {}); leaseRedis.disconnect(); }
  })().catch(() => { process.exitCode = 1; });
  process.on('SIGTERM', () => { void stop(); });
  process.on('SIGINT', () => { void stop(); });
  console.log(`Evumi app listening on ${cfg.port} (Redis lease)`);
} else if (process.env.EVUMI_HANDOFF === '1') {
  const { serveWithHandoff } = await import('@evumi/shared/handoff');
  const { dirname, join } = await import('node:path');
  const web = await webModule({ cacheDirectory: process.env.EVUMI_ASSET_CACHE_DIR || join(dirname(cfg.sqlitePath), '.web-assets') });
  const deployment = serveWithHandoff({
    directory: join(dirname(cfg.sqlitePath), '.app-ownership'), port: cfg.port,
    hostname: process.env.BIND_HOST || '127.0.0.1', secret: cfg.internalSecret,
    idleTimeout, compatibility: process.env.EVUMI_HANDOFF_COMPATIBILITY || '',
    advertiseHost: advertiseHost(), advertisePort: advertisePort(),
    cutover: cutover?.source(process.env.EVUMI_MIGRATION_SECRET || ''),
    bootstrap: process.env.EVUMI_HANDOFF_BOOTSTRAP === '1', shutdownGraceMs: graceMs,
  }, signal => {
    let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
    let app: { handle(request: Request): Promise<Response> } | undefined;
    const peers = new WeakMap<Request, string | undefined>();
    let replica: import('./storage/control-replica').ControlReplica | undefined;
    let seedRedis: ReturnType<typeof import('@evumi/queue').redis> | undefined;
    let closePromise: Promise<void> | undefined;
    return {
      async cutoverMetadata() {
        const { Database } = await import('bun:sqlite');
        const database = new Database(cfg.sqlitePath, { readonly: true });
        try { return { teamIds: database.query('SELECT id FROM teams ORDER BY id').all().map(row => (row as { id: string }).id) }; }
        finally { database.close(); }
      },
      async prepareCutover() {
        if (!cutover) throw new Error('Storage cutover is not configured');
        await cutover.assertPreparing();
        if (replica) return;
        const [{ ControlReplica }, { RedisLease }, { redis }] = await Promise.all([
          import('./storage/control-replica'), import('@evumi/shared/lease'), import('@evumi/queue'),
        ]);
        const connection = redis(cfg.redisUrl);
        connection.on('error', () => {});
        seedRedis = connection;
        try {
          if (connection.status !== 'ready') await new Promise<void>((resolve, reject) => {
            const finish = (error?: Error) => {
              clearTimeout(timer); connection.off('ready', onReady); connection.off('error', onError);
              error ? reject(error) : resolve();
            };
            const onReady = () => finish(), onError = (error: Error) => finish(error);
            const timer = setTimeout(() => finish(new Error('Migration Redis unavailable')), 5000);
            connection.once('ready', onReady); connection.once('error', onError);
          });
          const generation = await new RedisLease(connection, 'app', 15_000).reserveGeneration();
          replica = new ControlReplica(cutover.store, cfg.sqlitePath, { bootstrap: false, binary: process.env.LITESTREAM_BIN });
          await replica.seed(generation);
        } catch (error) {
          try { await replica?.close(); } finally { replica = undefined; connection.disconnect(); seedRedis = undefined; }
          throw error;
        }
      },
      async open() {
        runtime = await createRuntime(cfg);
        app = createApp({ ...runtime.services, getPeer: request => peers.get(request) }).use(web);
        // Validate intake before handing new traffic to this version. The full queue inspection
        // stays a start condition; readiness probes only run health().
        const { queue } = runtime.services;
        // A connected Redis that stops answering would hold these, and a shutdown, forever.
        await openStage('queue', () => abandonOn(signal, (async () => { await queue.health(); await queue.status(); })()));
        runtime.start();
      },
      fetch(request, peer) { peers.set(request, peer); return app!.handle(request); },
      close(signal) {
        return closePromise ??= (async () => {
          await runtime?.close(signal); runtime = undefined; app = undefined;
          await replica?.close(); replica = undefined;
          seedRedis?.disconnect(); seedRedis = undefined;
        })();
      },
    };
  });
  exitOnSignal('Evumi app', () => deployment.close());
  void deployment.ready.then(() => console.log('Evumi app handoff ready'), async () => {
    console.error('Evumi app handoff failed; exiting so the container can restart');
    // An owner may still be handing over to this instance: give that back before leaving.
    await deployment.close().catch(() => {});
    process.exit(1);
  });
} else {
const runtime = await createRuntime(cfg);
let getPeer: (request: Request) => string | undefined = () => undefined;
const app = createApp({
  ...runtime.services,
  getPeer: (request) => getPeer(request),
}).use(await webModule());
app.listen({
  port: cfg.port,
  hostname: process.env.BIND_HOST || "127.0.0.1",
  maxRequestBodySize: 512 * 1024 * 1024,
  idleTimeout,
});
getPeer = (request) => app.server?.requestIP(request)?.address;
runtime.start();
console.log(`Evumi app listening on ${cfg.port}`);

exitOnSignal("Evumi app", async () => {
  // Requests and queues share one limit; the database closes whatever they do.
  const signal = AbortSignal.timeout(graceMs * 0.6);
  await settleOrAbort(Promise.resolve(app.stop()), () => { void app.stop(true); }, signal);
  await runtime.close(signal);
});

}
