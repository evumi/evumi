import { intakeToken, intakeAuthHeader } from './intake-directory';
import { test, expect } from 'bun:test';
import { createOriginGatewayHandler, originGatewayPolicy } from './origin-gateway';
import { clientAddress } from './identity';
import { geoFromHeaders } from './geoip';
import { join } from 'node:path';

const secret = 'gateway-fixture-secret-'.repeat(2);
test('direct preview works while forged visitor and ownership headers are removed', () => {
  const policy = originGatewayPolicy({ secret, appUrl: 'https://evumi.preview.test', previewOrigin: 'https://evumi.preview.test' });
  const result = policy(new Request('https://evumi.preview.test/api/me', { headers: {
    'x-evumi-client-ip': '198.51.100.99', 'x-plausible-ip': '198.51.100.98', 'cf-connecting-ip': '198.51.100.97',
    'x-forwarded-for': '198.51.100.96', 'x-evumi-handoff-auth': 'forged', 'x-forwarded-host': 'other.test',
  } }), '192.0.2.20');
  expect(result.kind).toBe('application');
  if (result.kind === 'reject') throw new Error('preview rejected');
  expect(result.headers.get('x-forwarded-for')).toBe('192.0.2.20');
  expect(result.headers.get('cf-connecting-ip')).toBe('192.0.2.20');
  expect(result.headers.has('x-plausible-ip')).toBe(false);
  expect(result.headers.has('x-evumi-handoff-auth')).toBe(false);
  expect(result.headers.has('x-forwarded-host')).toBe(false);
  expect(policy(new Request('https://other.test/')).kind).toBe('reject');
});
test('production gateway keeps authentication and only authenticates the trusted visitor header', () => {
  const policy = originGatewayPolicy({ secret, appUrl: 'https://evumi.test' });
  expect(policy(new Request('https://evumi.test/'))).toEqual({ kind: 'reject', status: 403 });
  const result = policy(new Request('https://evumi.test/api/me', { headers: { 'x-evumi-gateway': secret, 'x-evumi-client-ip': '198.51.100.5' } }));
  expect(result.kind).toBe('application');
  if (result.kind === 'reject') throw new Error('authenticated request rejected');
  expect(result.headers.get('x-forwarded-for')).toBe('198.51.100.5');
  expect(result.headers.has('x-evumi-gateway')).toBe(false);
  expect(policy(new Request('https://evumi.test/_evumi/ready')).kind).toBe('health');
  expect(policy(new Request('https://evumi.test/_evumi/handoff', { headers: { 'x-evumi-gateway': secret } }))).toEqual({ kind: 'reject', status: 404 });
});
test('hosting panel calls pass without the gateway secret, pages and session requests do not', () => {
  const policy = originGatewayPolicy({ secret, appUrl: 'https://evumi.test' });
  const bearer = { authorization: 'Bearer token' };
  const kind = (path: string, init?: RequestInit) => policy(new Request('https://evumi.test' + path, init), '192.0.2.30').kind;
  expect(kind('/.well-known/evumi?enrollment_nonce=n')).toBe('application');
  expect(kind('/.well-known/oauth-authorization-server/api/auth')).toBe('application');
  expect(kind('/api/auth/oauth2/token', { method: 'POST' })).toBe('application');
  expect(kind('/api/auth/oauth2/revoke', { method: 'POST' })).toBe('application');
  expect(kind('/api/sdk/v1/grant', { headers: bearer })).toBe('application');
  expect(kind('/api/sdk/v1/sites', { method: 'POST', headers: bearer })).toBe('application');
  expect(kind('/api/sdk/v1/sites/s1/reports/summary', { method: 'POST', headers: bearer })).toBe('application');

  expect(kind('/api/sdk/v1/grant')).toBe('reject');
  expect(kind('/api/sdk/v1/sites', { method: 'POST' })).toBe('reject');
  expect(kind('/api/sdk/v1/sites', { headers: bearer })).toBe('reject');
  expect(kind('/api/auth/oauth2/token')).toBe('reject');
  expect(kind('/api/auth/oauth2/authorize')).toBe('reject');
  expect(kind('/api/auth/oauth2/register', { method: 'POST' })).toBe('reject');
  expect(kind('/api/sdk/v1/sites/s1/reports/../../../../api/me', { method: 'POST', headers: bearer })).toBe('reject');
  expect(kind('/api/me', { headers: bearer })).toBe('reject');
  const forged = policy(new Request('https://evumi.test/.well-known/evumi', { headers: { 'x-evumi-client-ip': '198.51.100.7' } }), '192.0.2.30');
  if (forged.kind === 'reject') throw new Error('discovery rejected');
  expect(forged.headers.get('x-forwarded-for')).toBe('192.0.2.30');
});
test('only bearer GET requests to a single SDK site bypass the gateway secret', () => {
  const policy = originGatewayPolicy({ secret, appUrl: 'https://evumi.test' });
  const kind = (path: string, authorization?: string, method = 'GET') =>
    policy(new Request('https://evumi.test' + path, {
      method, headers: authorization === undefined ? {} : { authorization },
    })).kind;
  expect(kind('/api/sdk/v1/sites/s1', 'Bearer token')).toBe('application');
  expect(kind('/api/sdk/v1/sites/s1', 'bearer invalid-token')).toBe('application');
  for (const authorization of [undefined, 'Basic token', 'Bearer', 'Bearer token extra'])
    expect(kind('/api/sdk/v1/sites/s1', authorization)).toBe('reject');
  for (const path of ['/api/sdk/v1/sites', '/api/sdk/v1/sites/', '/api/sdk/v1/sites/s1/settings', '/api/me'])
    expect(kind(path, 'Bearer token')).toBe('reject');
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'])
    expect(kind('/api/sdk/v1/sites/s1', 'Bearer token', method)).toBe('reject');
});
test('hosts list and add annotations on a single SDK site with a bearer token and nothing else', () => {
  const policy = originGatewayPolicy({ secret, appUrl: 'https://evumi.test' });
  const kind = (path: string, method: string, authorization?: string) =>
    policy(new Request('https://evumi.test' + path, { method, headers: authorization === undefined ? {} : { authorization } }), '192.0.2.31').kind;
  expect(kind('/api/sdk/v1/sites/s1/annotations', 'GET', 'Bearer token')).toBe('application');
  expect(kind('/api/sdk/v1/sites/s1/annotations', 'POST', 'Bearer token')).toBe('application');
  expect(kind('/api/sdk/v1/sites/s1/annotations', 'GET')).toBe('reject');
  expect(kind('/api/sdk/v1/sites/s1/annotations', 'POST')).toBe('reject');
  for (const method of ['PUT', 'PATCH', 'DELETE'])
    expect(kind('/api/sdk/v1/sites/s1/annotations', method, 'Bearer token')).toBe('reject');
  for (const path of ['/api/sdk/v1/sites/s1/annotations/a1', '/api/sdk/v1/sites/s1/annotationsx', '/api/sdk/v1/sites/s1/s2/annotations', '/api/sites/s1/annotations'])
    for (const method of ['GET', 'POST']) expect(kind(path, method, 'Bearer token')).toBe('reject');
});
test('preview login origin must match the configured application origin', () => {
  expect(() => originGatewayPolicy({ secret, appUrl: 'https://evumi.test', previewOrigin: 'https://preview.test' })).toThrow('must equal');
});

test('authenticated runtime peers reach the instance port with their peer envelope preserved', () => {
  const internalSecret = 'runtime-proof-'.repeat(4);
  const policy = originGatewayPolicy({ secret: 'origin-proof-'.repeat(4), internalSecret, appUrl: 'https://example.test' });
  const request = new Request('http://app-instance:8797/_evumi/owner', { headers: {
    'x-evumi-handoff-auth': internalSecret, 'x-evumi-handoff-peer': '198.51.100.4', 'x-evumi-gateway-peer': 'fake',
  } });
  const result = policy(request, '172.18.0.3');
  expect(result.kind).toBe('application');
  if (result.kind === 'reject') throw new Error('Expected authenticated peer');
  expect(result.headers.get('x-evumi-handoff-auth')).toBe(internalSecret);
  expect(result.headers.get('x-evumi-handoff-peer')).toBe('198.51.100.4');
  expect(result.headers.get('x-evumi-gateway-peer')).toBe('172.18.0.3');
  expect(policy(new Request('http://app-instance:8797/_evumi/owner', { headers: { 'x-evumi-handoff-auth': 'wrong' } })).kind).toBe('reject');
});


test('the derived intake token only passes the three internal collection endpoints', () => {
  const internalSecret = 'intake-gateway-proof-'.repeat(3);
  const policy = originGatewayPolicy({ secret: 'origin-proof-'.repeat(4), internalSecret, appUrl: 'https://example.test' });
  const headers = { [intakeAuthHeader]: intakeToken(internalSecret), 'x-evumi-handoff-auth': 'forged' };
  for (const [method, path] of [['GET', 'site'], ['GET', 'salts'], ['POST', 'sequence']]) {
    const result = policy(new Request('http://instance/_evumi/intake/' + path, { method, headers }));
    expect(result.kind).toBe('application');
    if (result.kind !== 'reject') expect(result.headers.get('x-evumi-handoff-auth')).toBeNull();
  }
  for (const [method, path] of [['GET', '/_evumi/intake/sequence'], ['POST', '/_evumi/intake/site'], ['POST', '/_evumi/cutover'], ['GET', '/_evumi/owner'], ['GET', '/settings']]) {
    expect(policy(new Request('http://instance' + path, { method, headers })).kind).toBe('reject');
  }
  expect(policy(new Request('http://instance/_evumi/intake/site', { headers: { [intakeAuthHeader]: 'wrong' } })).kind).toBe('reject');
});

test('location headers survive only from the authenticated gateway Worker', () => {
  const policy = originGatewayPolicy({ secret, appUrl: 'https://evumi.test', previewOrigin: 'https://evumi.test' });
  const forged = { 'cf-ipcountry': 'KP', 'cf-ipcity': 'Forged', 'x-vercel-ip-country': 'KP', 'cloudfront-viewer-country': 'KP', 'x-evumi-client-country': 'KP', 'x-berth-client-country': 'SG' };
  const direct = policy(new Request('https://evumi.test/api/event', { method: 'POST', headers: forged }), '192.0.2.20');
  if (direct.kind === 'reject') throw new Error('preview rejected');
  for (const name of ['cf-ipcountry', 'cf-ipcity', 'x-vercel-ip-country', 'cloudfront-viewer-country', 'x-evumi-client-country']) expect(direct.headers.has(name)).toBe(false);
  // Berth's edge strips client X-Berth-* itself; the gateway leaves its value alone.
  expect(direct.headers.get('x-berth-client-country')).toBe('SG');
  const worker = policy(new Request('https://evumi.test/api/event', { method: 'POST', headers: {
    ...forged, 'x-evumi-gateway': secret, 'x-evumi-client-ip': '198.51.100.5', 'x-evumi-client-country': 'BR',
    'x-evumi-client-region-code': 'SP', 'x-evumi-client-region': 'S%C3%A3o%20Paulo', 'x-evumi-client-city': 'S%C3%A3o%20Paulo',
    'x-evumi-client-latitude': '-23.5', 'x-evumi-client-longitude': '-46.6',
  } }));
  if (worker.kind === 'reject') throw new Error('gateway rejected');
  // Percent-encoded names become the Latin-1 form of their UTF-8 bytes, as Cloudflare's own headers arrive.
  expect(Object.fromEntries([...worker.headers].filter(([name]) => /^(cf-ip|cf-region|x-evumi-client-c)/.test(name)))).toEqual({
    'cf-ipcountry': 'BR', 'cf-region-code': 'SP', 'cf-region': 'S\u00c3\u00a3o Paulo', 'cf-ipcity': 'S\u00c3\u00a3o Paulo', 'cf-iplatitude': '-23.5', 'cf-iplongitude': '-46.6',
  });
  expect(geoFromHeaders(worker.headers, ['cloudflare'])).toMatchObject({ country: 'BR', region: 'São Paulo', city: 'São Paulo' });
  // Invalid encodings, raw non-ASCII and encoded control characters are dropped, never forwarded or thrown.
  for (const city of ['%E0%A4%A', 'S\u00c3\u00a3o', 'a%0D%0Ab', '%00']) {
    const result = policy(new Request('https://evumi.test/api/event', { method: 'POST', headers: { 'x-evumi-gateway': secret, 'x-evumi-client-country': 'BR', 'x-evumi-client-city': city } }));
    if (result.kind === 'reject') throw new Error('gateway rejected');
    expect([city, result.headers.has('cf-ipcity'), result.headers.get('cf-ipcountry')]).toEqual([city, false, 'BR']);
  }
});

test('Worker location names reach the app intact through a real Bun hop', async () => {
  const policy = originGatewayPolicy({ secret, appUrl: 'https://evumi.test' });
  const app = Bun.serve({ port: 0, fetch: request => Response.json(geoFromHeaders(request.headers, ['cloudflare'])) });
  try {
    for (const name of ['São Paulo', 'Zürich', '東京', 'Kraków']) {
      const decision = policy(new Request('https://evumi.test/api/event', { method: 'POST', headers: {
        'x-evumi-gateway': secret, 'x-evumi-client-country': 'BR', 'x-evumi-client-region': encodeURIComponent(name), 'x-evumi-client-city': encodeURIComponent(name),
      } }));
      if (decision.kind === 'reject') throw new Error('gateway rejected');
      const located = await (await fetch(`http://127.0.0.1:${app.port}/api/event`, { method: 'POST', headers: decision.headers })).json();
      expect(located).toMatchObject({ country: 'BR', region: name, city: name });
    }
  } finally { app.stop(true); }
});

test('behind Berth, the gateway Worker\'s visitor replaces the X-Berth-Client-* of its Cloudflare egress', () => {
  const policy = originGatewayPolicy({ secret, appUrl: 'https://evumi.test' });
  // Worker -> Berth -> origin gateway: Berth describes the connection it saw, the Worker's egress.
  const egress = { 'x-berth-client-ip': '2a06:98c0:3600::103', 'x-berth-client-country': 'US' };
  const worker = policy(new Request('https://evumi.test/api/event', { method: 'POST', headers: {
    ...egress, 'x-evumi-gateway': secret, 'x-evumi-client-ip': '198.51.100.5', 'x-evumi-client-country': 'BR',
  } }), '10.0.0.7');
  if (worker.kind === 'reject') throw new Error('gateway rejected');
  expect(worker.headers.has('x-berth-client-ip')).toBe(false);
  expect(worker.headers.has('x-berth-client-country')).toBe(false);
  // GEO_HEADERS=berth,cloudflare: the visitor's address and Cloudflare's location for it.
  expect(clientAddress(new Request('http://127.0.0.1/api/event', { headers: worker.headers }), '127.0.0.1', true)).toBe('198.51.100.5');
  expect(geoFromHeaders(worker.headers, ['berth', 'cloudflare'])?.country).toBe('BR');
  // A request that reached Berth directly keeps Berth's own values.
  const direct = policy(new Request('https://evumi.test/.well-known/evumi', { headers: { 'x-berth-client-ip': '203.0.113.8', 'x-berth-client-country': 'SG' } }), '10.0.0.7');
  if (direct.kind === 'reject') throw new Error('server call rejected');
  expect([direct.headers.get('x-berth-client-ip'), direct.headers.get('x-berth-client-country')]).toEqual(['203.0.113.8', 'SG']);
});

test('originGatewayPolicy strips fixed hop-by-hop headers and refuses Connection-based security header stripping', () => {
  const internalSecret = 'runtime-proof-'.repeat(4);
  const policy = originGatewayPolicy({ secret, internalSecret, appUrl: 'https://evumi.test' });
  const hopHeaders = {
    'x-evumi-gateway': secret,
    'x-evumi-client-ip': '198.51.100.5',
    'x-evumi-client-country': 'BR',
    origin: 'https://evil.test',
    connection: 'keep-alive, origin, x-evumi-client-ip, x-evumi-client-country, x-berth-client-ip, x-evumi-handoff-peer',
    'keep-alive': 'timeout=5',
    'proxy-connection': 'keep-alive',
    te: 'trailers',
    'x-request-id': 'req-1',
  };
  const publicDecision = policy(new Request('https://evumi.test/api/event', { method: 'POST', headers: hopHeaders }));
  expect(publicDecision.kind).toBe('application');
  if (publicDecision.kind !== 'reject') {
    for (const h of ['connection', 'keep-alive', 'proxy-connection', 'te']) {
      expect(publicDecision.headers.has(h)).toBe(false);
    }
    expect(publicDecision.headers.get('origin')).toBe('https://evil.test');
    expect(publicDecision.headers.get('x-forwarded-for')).toBe('198.51.100.5');
    expect(publicDecision.headers.get('cf-ipcountry')).toBe('BR');
    expect(publicDecision.headers.get('x-request-id')).toBe('req-1');
  }
  const directDecision = policy(new Request('https://evumi.test/.well-known/evumi', {
    headers: {
      connection: 'x-berth-client-ip, x-berth-client-country',
      'x-berth-client-ip': '203.0.113.8',
      'x-berth-client-country': 'SG',
    },
  }), '10.0.0.7');
  expect(directDecision.kind).toBe('application');
  if (directDecision.kind !== 'reject') {
    expect(directDecision.headers.get('x-berth-client-ip')).toBe('203.0.113.8');
    expect(directDecision.headers.get('x-berth-client-country')).toBe('SG');
  }
  const peerDecision = policy(new Request('https://evumi.test/_evumi/owner', {
    headers: { ...hopHeaders, 'x-evumi-handoff-auth': internalSecret, 'x-evumi-handoff-peer': '198.51.100.4' },
  }), '10.0.0.2');
  expect(peerDecision.kind).toBe('application');
  if (peerDecision.kind !== 'reject') {
    expect(peerDecision.headers.has('keep-alive')).toBe(false);
    expect(peerDecision.headers.get('x-evumi-handoff-peer')).toBe('198.51.100.4');
  }
});

test('createOriginGatewayHandler retries bodyless GET/HEAD on keep-alive resets, skips retry on ECONNREFUSED/POST, and forwards gzip/health cleanly', async () => {
  const gz = Bun.gzipSync(Buffer.from('gateway-gzip-ok'));
  const backend = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 120,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === '/health/ready') return new Response('ready', { status: 200 });
      if (path === '/gzip') {
        return new Response(gz, {
          headers: {
            'content-type': 'text/plain',
            'content-encoding': 'gzip',
            'content-length': String(gz.byteLength),
            'keep-alive': 'timeout=5',
          },
        });
      }
      if (path === '/api/event') {
        return new Response(null, { status: 202, headers: { 'access-control-allow-origin': '*', 'keep-alive': 'timeout=5' } });
      }
      return new Response('ok', { headers: { 'keep-alive': 'timeout=5' } });
    },
  });

  let getAttempts = 0;
  let headAttempts = 0;
  let refusedAttempts = 0;
  let postAttempts = 0;
  let simulateReset = false;
  const wrappedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? 'GET';
    if (simulateReset && method === 'GET' && url.pathname === '/ok' && getAttempts++ === 0) {
      throw Object.assign(new TypeError('ECONNRESET'), { code: 'ECONNRESET' });
    }
    if (simulateReset && method === 'HEAD' && url.pathname === '/ok' && headAttempts++ === 0) {
      throw Object.assign(new TypeError('ConnectionClosed'), { code: 'ConnectionClosed' });
    }
    if (simulateReset && method === 'GET' && url.pathname === '/refused') {
      refusedAttempts++;
      throw Object.assign(new TypeError('ECONNREFUSED'), { code: 'ECONNREFUSED' });
    }
    if (simulateReset && method === 'POST' && url.pathname === '/api/event') {
      postAttempts++;
      throw Object.assign(new TypeError('ECONNRESET'), { code: 'ECONNRESET' });
    }
    return fetch(input, init);
  }) as typeof fetch;

  const handler = createOriginGatewayHandler({
    secret,
    appUrl: 'https://evumi.test',
    upstreamUrl: `http://127.0.0.1:${backend.port}`,
    fetch: wrappedFetch,
  });
  const gateway = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 120,
    fetch: (request, server) => handler(request, server.requestIP(request)?.address),
  });

  try {
    const base = `http://127.0.0.1:${gateway.port}`;
    expect((await fetch(`${base}/health/ready`)).status).toBe(200);
    expect(await (await fetch(`${base}/health/ready`)).text()).toBe('ok');

    const gzipRes = await fetch(`${base}/gzip`, { headers: { 'x-evumi-gateway': secret } });
    expect(gzipRes.status).toBe(200);
    expect(gzipRes.headers.has('keep-alive')).toBe(false);
    expect(await gzipRes.text()).toBe('gateway-gzip-ok');

    const eventRes = await fetch(`${base}/api/event`, {
      method: 'POST',
      headers: { 'x-evumi-gateway': secret, 'content-type': 'text/plain' },
      body: '{}',
    });
    expect(eventRes.status).toBe(202);
    expect(eventRes.headers.has('keep-alive')).toBe(false);

    // Transient keep-alive resets on bodyless GET/HEAD retry once and succeed.
    simulateReset = true;
    const retried = await fetch(`${base}/ok`, { headers: { 'x-evumi-gateway': secret } });
    expect(retried.status).toBe(200);
    expect(await retried.text()).toBe('ok');
    expect(getAttempts).toBe(2);

    const retriedHead = await fetch(`${base}/ok`, { method: 'HEAD', headers: { 'x-evumi-gateway': secret } });
    expect(retriedHead.status).toBe(200);
    expect(await retriedHead.text()).toBe('');
    expect(headAttempts).toBe(2);

    // ECONNREFUSED fails fast without retrying.
    const refused = await fetch(`${base}/refused`, { headers: { 'x-evumi-gateway': secret } });
    expect(refused.status).toBe(503);
    expect(refusedAttempts).toBe(1);

    // Transient reset on POST with body never retries and returns clean 503 Unavailable.
    const failedPost = await fetch(`${base}/api/event`, {
      method: 'POST',
      headers: { 'x-evumi-gateway': secret, 'content-type': 'text/plain' },
      body: '{"n":"pageview"}',
    });
    expect(failedPost.status).toBe(503);
    expect(failedPost.headers.get('cache-control')).toBe('no-store');
    expect(await failedPost.text()).toBe('Unavailable');
    expect(postAttempts).toBe(1);
  } finally {
    gateway.stop(true);
    backend.stop(true);
  }
});

test('berth-gateway rejects invalid HTTP_IDLE_TIMEOUT_SECONDS before starting', async () => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, '../../../../scripts/berth-gateway.ts')], {
    env: {
      ...process.env,
      EVUMI_ORIGIN_SECRET: secret,
      APP_URL: 'https://evumi.test',
      HTTP_IDLE_TIMEOUT_SECONDS: '256',
      PORT: '0',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(await child.exited).not.toBe(0);
  expect(await new Response(child.stderr).text()).toContain('HTTP_IDLE_TIMEOUT_SECONDS must be an integer between 1 and 255');
});
