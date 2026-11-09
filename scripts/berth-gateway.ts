import { originGatewayPolicy } from '../apps/server/src/services/origin-gateway';

const policy = originGatewayPolicy({ secret: process.env.EVUMI_ORIGIN_SECRET || '', appUrl: process.env.APP_URL || '',
  internalSecret: process.env.INTERNAL_API_SECRET, previewOrigin: process.env.EVUMI_DIRECT_PREVIEW_ORIGIN });
const publicPort = Number(process.env.PORT || 8797);
const internalPort = Number(process.env.EVUMI_INTERNAL_PORT || 8787);
if (publicPort === internalPort) throw new Error('Gateway and application ports must differ');
process.env.PORT = String(internalPort);
process.env.EVUMI_HANDOFF_PORT = String(publicPort);
await import('../apps/server/src/index');
const server = Bun.serve({
  hostname: '0.0.0.0', port: publicPort, idleTimeout: 60, maxRequestBodySize: 512 * 1024 * 1024,
  async fetch(request, server) {
    const decision = policy(request, server.requestIP(request)?.address);
    if (decision.kind === 'reject') return new Response(decision.status === 404 ? 'Not found' : 'Forbidden', { status: decision.status });
    const url = new URL(request.url), upstream = new URL(`http://127.0.0.1:${internalPort}`);
    upstream.pathname = url.pathname; upstream.search = url.search;
    try {
      const response = await fetch(upstream, { method: request.method, headers: decision.headers, body: request.body, redirect: 'manual', signal: request.signal });
      if (decision.kind !== 'health') return response;
      await response.body?.cancel();
      return new Response(response.ok ? 'ok' : 'unavailable', { status: response.ok ? 200 : 503, headers: { 'cache-control': 'no-store' } });
    } catch { return new Response('Unavailable', { status: 503, headers: { 'cache-control': 'no-store' } }); }
  },
});
process.on('SIGTERM', () => { void server.stop(); });
process.on('SIGINT', () => { void server.stop(); });
