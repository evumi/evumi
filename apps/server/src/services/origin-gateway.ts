import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

type Decision = { kind: 'health' | 'application'; headers: Headers } | { kind: 'reject'; status: number };

// A hosting panel (Berth) reaches the instance through its own ingress, not the CDN that adds the
// gateway secret. These calls carry their own proof (nonce signature, client authentication, bearer
// token), so they pass without the secret; pages and session requests still need the CDN.
const serverCalls: { method: string; path: string | RegExp; bearer?: true }[] = [
  { method: 'GET', path: '/.well-known/evumi' },
  { method: 'GET', path: '/.well-known/oauth-authorization-server/api/auth' },
  { method: 'POST', path: '/api/auth/oauth2/token' },
  { method: 'POST', path: '/api/auth/oauth2/revoke' },
  { method: 'GET', path: '/api/sdk/v1/grant', bearer: true },
  { method: 'GET', path: /^\/api\/sdk\/v1\/sites\/[^/]+$/, bearer: true },
  { method: 'POST', path: /^\/api\/sdk\/v1\/sites(?:\/[^/]+\/reports\/.+)?$/, bearer: true },
];

function serverCall(request: Request, pathname: string) {
  const bearer = /^Bearer \S+$/i.test(request.headers.get('authorization') ?? '');
  return serverCalls.some(c => c.method === request.method && (!c.bearer || bearer) &&
    (typeof c.path === 'string' ? c.path === pathname : c.path.test(pathname)));
}

export function originGatewayPolicy(options: { secret: string; appUrl: string; previewOrigin?: string }) {
  if (options.secret.length < 32) throw new Error('Origin gateway requires a secret of at least 32 characters');
  const app = new URL(options.appUrl);
  const preview = options.previewOrigin ? new URL(options.previewOrigin) : undefined;
  if (preview && (preview.origin !== app.origin || preview.href !== preview.origin + '/' ||
      (preview.protocol !== 'https:' && !(preview.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(preview.hostname))))) {
    throw new Error('Direct preview origin must equal APP_URL origin and use HTTPS (loopback HTTP allowed)');
  }
  return (request: Request, peer?: string): Decision => {
    const url = new URL(request.url);
    // Ownership controls are private to the service network, never exposed at the gateway.
    if (url.pathname.startsWith('/_evumi/') && url.pathname !== '/_evumi/ready') return { kind: 'reject', status: 404 };
    const supplied = Buffer.from(request.headers.get('x-evumi-gateway') || '');
    const expected = Buffer.from(options.secret);
    const authenticated = supplied.length === expected.length && timingSafeEqual(supplied, expected);
    const health = request.method === 'GET' && ['/health/live', '/health/ready', '/health/reports', '/_evumi/ready'].includes(url.pathname);
    const directPreview = preview && url.host === preview.host;
    if (!authenticated && !directPreview && !health && !serverCall(request, url.pathname)) return { kind: 'reject', status: 403 };
    const headers = new Headers(request.headers);
    const forwardedIP = authenticated ? headers.get('x-evumi-client-ip') || '' : peer || '';
    for (const key of ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'cf-connecting-ip', 'true-client-ip',
      'x-plausible-ip', 'b-forwarded-for', 'x-evumi-client-ip', 'x-evumi-gateway', 'x-evumi-handoff-auth', 'x-evumi-handoff-peer', 'x-evumi-handoff-hop', 'connection']) headers.delete(key);
    if (isIP(forwardedIP)) {
      headers.set('x-forwarded-for', forwardedIP);
      headers.set('x-real-ip', forwardedIP);
      headers.set('cf-connecting-ip', forwardedIP);
    }
    headers.set('host', app.host);
    headers.set('x-forwarded-proto', app.protocol.slice(0, -1));
    return { kind: health && !authenticated ? 'health' : 'application', headers };
  };
}
