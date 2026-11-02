import { config } from "@evumi/shared";
import { createApp } from "./server";
import { createRuntime } from "./runtime";
import { webModule } from "./module/web";

const cfg = config();
if (process.env.EVUMI_HANDOFF === '1') {
  const { serveWithHandoff } = await import('@evumi/shared/handoff');
  const { dirname, join } = await import('node:path');
  const web = await webModule({ cacheDirectory: process.env.EVUMI_ASSET_CACHE_DIR || join(dirname(cfg.sqlitePath), '.web-assets') });
  const deployment = serveWithHandoff({
    directory: join(dirname(cfg.sqlitePath), '.app-ownership'), port: cfg.port,
    hostname: process.env.BIND_HOST || '127.0.0.1', secret: cfg.internalSecret,
    compatibility: process.env.EVUMI_HANDOFF_COMPATIBILITY || '',
    advertiseHost: process.env.EVUMI_HANDOFF_HOST,
    bootstrap: process.env.EVUMI_HANDOFF_BOOTSTRAP === '1',
  }, () => {
    let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
    let app: { handle(request: Request): Promise<Response> } | undefined;
    const peers = new WeakMap<Request, string | undefined>();
    return {
      async open() {
        runtime = await createRuntime(cfg);
        app = createApp({ ...runtime.services, getPeer: request => peers.get(request) }).use(web);
        // Validate intake before handing new traffic to this version.
        await runtime.services.queue.health();
        runtime.start();
      },
      fetch(request, peer) { peers.set(request, peer); return app!.handle(request); },
      async close() { await runtime?.close(); runtime = undefined; app = undefined; },
    };
  });
  process.on('SIGTERM', () => { void deployment.close().catch(() => { process.exitCode = 1; }); });
  process.on('SIGINT', () => { void deployment.close().catch(() => { process.exitCode = 1; }); });
  void deployment.ready.then(() => console.log('Evumi app handoff ready'), () => {
    console.error('Evumi app handoff failed; exiting so the container can restart');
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
  idleTimeout: 60,
});
getPeer = (request) => app.server?.requestIP(request)?.address;
runtime.start();
console.log(`Evumi app listening on ${cfg.port}`);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await app.stop();
  await runtime.close();
}
process.on("SIGTERM", () => {
  void stop();
});
process.on("SIGINT", () => {
  void stop();
});

}
