import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import {
  isKeepAliveResetError,
  proxyFetchInit,
  proxyResponse,
  stripHopByHopHeaders,
} from '@evumi/shared/http-server';
import { intakeAuthHeader, intakeToken } from './intake-directory';
import { geoHeaderSources } from './geoip';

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
  { method: 'GET', path: /^\/api\/sdk\/v1\/sites\/[^/]+(?:\/annotations)?$/, bearer: true },
  { method: 'POST', path: /^\/api\/sdk\/v1\/sites(?:\/[^/]+\/(?:reports\/.+|annotations))?$/, bearer: true },
];

// The gateway Worker sends request.cf's location under these names; only an authenticated
// request may carry them, and they become the Cloudflare headers GEO_HEADERS=cloudflare reads.
// Region and city names are percent-encoded UTF-8 (`encoded`).
const gatewayLocation: [string, string, encoded?: true][] = [
  ['x-evumi-client-country', 'cf-ipcountry'], ['x-evumi-client-region-code', 'cf-region-code'],
  ['x-evumi-client-region', 'cf-region', true], ['x-evumi-client-city', 'cf-ipcity', true],
  ['x-evumi-client-latitude', 'cf-iplatitude'], ['x-evumi-client-longitude', 'cf-iplongitude'],
];
/**
 * A Worker location value as the header the app reads. Encoded names are decoded and set as the
 * Latin-1 form of their UTF-8 bytes, which Bun forwards byte for byte and geoip.ts decodes, as it
 * does Cloudflare's own headers. Anything malformed (invalid encoding, raw non-ASCII, control
 * characters) is dropped.
 */
function locationValue(value: string | null, encoded = false) {
  if (!value || !/^[\x20-\x7e]+$/.test(value)) return '';
  if (!encoded) return value;
  let text: string;
  try { text = decodeURIComponent(value); } catch { return ''; }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(text)) return '';
  return Buffer.from(text, 'utf8').toString('latin1');
}
// Location headers a client could forge. Berth's own X-Berth-* are stripped by Berth's edge.
const forgeableLocation = [
  ...gatewayLocation.map(([name]) => name),
  ...(['cloudflare', 'vercel', 'cloudfront'] as const).flatMap(source =>
    Object.entries(geoHeaderSources[source]).filter(([key]) => key !== 'encoded').map(([, name]) => name as string)),
];

function serverCall(request: Request, pathname: string) {
  const bearer = /^Bearer \S+$/i.test(request.headers.get('authorization') ?? '');
  return serverCalls.some(c => c.method === request.method && (!c.bearer || bearer) &&
    (typeof c.path === 'string' ? c.path === pathname : c.path.test(pathname)));
}

export function originGatewayPolicy(options: { secret: string; appUrl: string; previewOrigin?: string; internalSecret?: string }) {
  if (options.secret.length < 32) throw new Error('Origin gateway requires a secret of at least 32 characters');
  const app = new URL(options.appUrl);
  const preview = options.previewOrigin ? new URL(options.previewOrigin) : undefined;
  if (preview && (preview.origin !== app.origin || preview.href !== preview.origin + '/' ||
      (preview.protocol !== 'https:' && !(preview.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(preview.hostname))))) {
    throw new Error('Direct preview origin must equal APP_URL origin and use HTTPS (loopback HTTP allowed)');
  }
  return (request: Request, peer?: string): Decision => {
    const url = new URL(request.url);
    // Per-instance aliases reach this gateway port. Only authenticated runtime peers may
    // bypass the public-origin policy, and their original peer proof stays intact.
    if (options.internalSecret && options.internalSecret.length >= 32) {
      const actual = Buffer.from(request.headers.get('x-evumi-handoff-auth') || '');
      const expected = Buffer.from(options.internalSecret);
      if (actual.length === expected.length && timingSafeEqual(actual, expected)) {
        const headers = stripHopByHopHeaders(new Headers(request.headers));
        headers.delete('x-evumi-gateway-peer');
        if (peer && isIP(peer)) headers.set('x-evumi-gateway-peer', peer);
        return { kind: 'application', headers };
      }
    }
    const intakePath = request.method === 'GET' && ['/_evumi/intake/site', '/_evumi/intake/salts'].includes(url.pathname)
      || request.method === 'POST' && url.pathname === '/_evumi/intake/sequence';
    if (intakePath && options.internalSecret && options.internalSecret.length >= 32) {
      const supplied = Buffer.from(request.headers.get(intakeAuthHeader) || '');
      const expected = Buffer.from(intakeToken(options.internalSecret));
      if (supplied.length === expected.length && timingSafeEqual(supplied, expected)) {
        const headers = stripHopByHopHeaders(new Headers(request.headers));
        for (const name of ['x-evumi-handoff-auth', 'x-evumi-handoff-peer', 'x-evumi-handoff-hop', 'x-evumi-gateway-peer']) headers.delete(name);
        return { kind: 'application', headers };
      }
    }
    // Other callers cannot reach private runtime controls through the public gateway.
    if (url.pathname.startsWith('/_evumi/') && url.pathname !== '/_evumi/ready') return { kind: 'reject', status: 404 };
    const supplied = Buffer.from(request.headers.get('x-evumi-gateway') || '');
    const expected = Buffer.from(options.secret);
    const authenticated = supplied.length === expected.length && timingSafeEqual(supplied, expected);
    const health = request.method === 'GET' && ['/health/live', '/health/ready', '/health/reports', '/_evumi/ready'].includes(url.pathname);
    const directPreview = preview && url.host === preview.host;
    if (!authenticated && !directPreview && !health && !serverCall(request, url.pathname)) return { kind: 'reject', status: 403 };
    const headers = stripHopByHopHeaders(new Headers(request.headers));
    const forwardedIP = authenticated ? headers.get('x-evumi-client-ip') || '' : peer || '';
    for (const key of ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'cf-connecting-ip', 'true-client-ip',
      'x-plausible-ip', 'b-forwarded-for', 'x-evumi-client-ip', 'x-evumi-gateway', 'x-evumi-handoff-auth', 'x-evumi-handoff-peer', 'x-evumi-handoff-hop', 'x-evumi-gateway-peer']) headers.delete(key);
    const location = authenticated ? gatewayLocation.map(([from, to, encoded]) => [to, locationValue(headers.get(from), encoded)] as const) : [];
    for (const key of forgeableLocation) headers.delete(key);
    // Behind Berth, its X-Berth-Client-* describe the connection Berth saw: for the gateway Worker
    // that is Cloudflare's egress, not the visitor the Worker vouches for in x-evumi-client-*.
    if (authenticated) for (const key of ['x-berth-client-ip', 'x-berth-client-country']) headers.delete(key);
    for (const [name, value] of location) if (value) headers.set(name, value);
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

export type OriginGatewayHandlerOptions = {
  secret: string;
  appUrl: string;
  previewOrigin?: string;
  internalSecret?: string;
  upstreamUrl: string;
  fetch?: typeof fetch;
};

/**
 * Forward public and peer requests from the origin gateway listener to the internal app server,
 * normalizing health probes, stripping hop-by-hop headers, and retrying bodyless GET/HEAD once
 * if an idle loopback connection closes mid-dispatch.
 */
export function createOriginGatewayHandler(options: OriginGatewayHandlerOptions) {
  const policy = originGatewayPolicy(options);
  const requestUpstream = options.fetch ?? fetch;
  const upstreamBase = new URL(options.upstreamUrl);

  return async (request: Request, peer?: string): Promise<Response> => {
    const decision = policy(request, peer);
    if (decision.kind === 'reject') {
      return new Response(decision.status === 404 ? 'Not found' : 'Forbidden', { status: decision.status });
    }
    const url = new URL(request.url);
    const upstream = new URL(upstreamBase.href);
    upstream.pathname = url.pathname;
    upstream.search = url.search;
    const canRetry = (request.method === 'GET' || request.method === 'HEAD') && request.body === null;
    try {
      let response: Response;
      for (let attempt = 0; ; attempt++) {
        try {
          response = await requestUpstream(
            upstream,
            proxyFetchInit({
              method: request.method,
              headers: new Headers(decision.headers),
              body: request.body,
              redirect: 'manual',
              signal: request.signal,
            }),
          );
          break;
        } catch (error) {
          if (!canRetry || attempt > 0 || request.signal.aborted || !isKeepAliveResetError(error)) {
            throw error;
          }
        }
      }
      if (decision.kind !== 'health') return proxyResponse(request.method, response);
      await response.body?.cancel();
      return new Response(response.ok ? 'ok' : 'unavailable', {
        status: response.ok ? 200 : 503,
        headers: { 'cache-control': 'no-store' },
      });
    } catch {
      return new Response('Unavailable', { status: 503, headers: { 'cache-control': 'no-store' } });
    }
  };
}
