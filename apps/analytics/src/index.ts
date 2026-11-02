import { config } from '@evumi/shared';
import { createAnalyticsRuntime } from './runtime';
import { join } from 'node:path';
const cfg = config();
if (process.env.EVUMI_HANDOFF === '1') {
  const { serveWithHandoff } = await import('@evumi/shared/handoff');
  const deployment = serveWithHandoff({
    directory: join(cfg.dataDir, '.analytics-ownership'), port: cfg.analyticsPort,
    hostname: process.env.BIND_HOST || '127.0.0.1', secret: cfg.internalSecret,
    compatibility: process.env.EVUMI_HANDOFF_COMPATIBILITY || '',
    advertiseHost: process.env.EVUMI_HANDOFF_HOST,
    bootstrap: process.env.EVUMI_HANDOFF_BOOTSTRAP === '1',
  }, () => createAnalyticsRuntime(cfg));
  process.on('SIGTERM', () => { void deployment.close().catch(() => { process.exitCode = 1; }); });
  process.on('SIGINT', () => { void deployment.close().catch(() => { process.exitCode = 1; }); });
  void deployment.ready.then(() => console.log('Evumi analytics handoff ready'), () => {
    console.error('Evumi analytics handoff failed; exiting so the container can restart');
    process.exit(1);
  });
} else {
  const runtime = createAnalyticsRuntime(cfg);
  await runtime.open();
  const server = Bun.serve({ port: cfg.analyticsPort, hostname: process.env.BIND_HOST || '127.0.0.1', fetch: request => runtime.fetch(request) });
  console.log(`Evumi analytics listening on ${cfg.analyticsPort}`);
  let stopping = false;
  async function stop() { if (stopping) return; stopping = true; await server.stop(); await runtime.close(); }
  process.on('SIGTERM', () => { void stop(); }); process.on('SIGINT', () => { void stop(); });
}
