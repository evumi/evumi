import { serverIdleTimeoutSeconds } from '@evumi/shared/http-server';
import { createOriginGatewayHandler } from '../apps/server/src/services/origin-gateway';

const idleTimeout = serverIdleTimeoutSeconds();
const publicPort = Number(process.env.PORT || 8797);
const internalPort = Number(process.env.EVUMI_INTERNAL_PORT || 8787);
if (!Number.isInteger(publicPort) || publicPort < 1 || publicPort > 65535) throw new Error('Invalid PORT');
if (!Number.isInteger(internalPort) || internalPort < 1 || internalPort > 65535) throw new Error('Invalid EVUMI_INTERNAL_PORT');
if (publicPort === internalPort) throw new Error('Gateway and application ports must differ');
const handler = createOriginGatewayHandler({
  secret: process.env.EVUMI_ORIGIN_SECRET || '',
  appUrl: process.env.APP_URL || '',
  internalSecret: process.env.INTERNAL_API_SECRET,
  previewOrigin: process.env.EVUMI_DIRECT_PREVIEW_ORIGIN,
  upstreamUrl: `http://127.0.0.1:${internalPort}`,
});
process.env.PORT = String(internalPort);
process.env.EVUMI_HANDOFF_PORT = String(publicPort);
await import('../apps/server/src/index');
const server = Bun.serve({
  hostname: '0.0.0.0', port: publicPort, idleTimeout, maxRequestBodySize: 512 * 1024 * 1024,
  fetch: (request, server) => handler(request, server.requestIP(request)?.address),
  error: () => new Response('Service operation failed', { status: 500 }),
});
process.on('SIGTERM', () => { void server.stop(); });
process.on('SIGINT', () => { void server.stop(); });
