import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ControlDatabase, createApiKey } from "@evumi/db";
import type { IngestQueue, ImportQueue } from "@evumi/queue";
import { breakdownCardPaths, defaultPublicSettings, type Receipt, type BotReceipt } from "@evumi/shared";
import { createApp } from "./server";
import { webModule } from "./module/web";
import { ImportService } from "./services/imports";
import type { ServerConfig } from "./types";
import { visitorId } from "./services/identity";
import { trustedAuthHeaders } from "./services/auth-request";
import { serveWithHandoff } from "@evumi/shared/handoff";

async function fixture(response?: (path:string, body:Record<string,unknown>) => unknown, options: { getPeer?: (request: Request) => string | undefined } = {}) {
  const db = new ControlDatabase(":memory:");
  const directory = mkdtempSync(join(tmpdir(), "evumi-modules-"));
  const receipts: Receipt[] = [];
  const botReceipts: BotReceipt[] = [];
  const bots = { async enqueue(batch: BotReceipt[]) { botReceipts.push(...batch); return true; } };
  const queries: { path: string; body: Record<string, unknown> }[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/health") return Response.json({ status: "ok" });
      queries.push({
        path,
        body: (await request.json()) as Record<string, unknown>,
      });
      return Response.json(response ? response(path, queries.at(-1)!.body) : { received: true });
    },
  });
  const config: ServerConfig = {
    appUrl: "http://localhost:8787",
    port: 8787,
    sqlitePath: ":memory:",
    redisUrl: "redis://localhost:6379",
    analyticsUrl: `http://127.0.0.1:${upstream.port}`,
    analyticsPort: upstream.port!,
    dataDir: directory,
    importsDir: directory,
    authSecret: crypto.randomUUID() + crypto.randomUUID(),
    internalSecret: crypto.randomUUID(),
    trustProxy: false,
    allowSignup: true,
  };
  const queue = {
    async health() {},
    async enqueue(batch: Receipt[]) {
      receipts.push(...batch);
    },
  } as unknown as IngestQueue;
  const importQueue = {
    async add() {},
    async close() {},
  } as unknown as ImportQueue;
  const imports = new ImportService(db, importQueue, directory);
  // Auth rate limits per client address; give each fixture its own.
  const peer = `198.18.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}`;
  const app = createApp({ config, db, queue, bots, imports, getPeer: request => options.getPeer ? options.getPeer(request) ?? peer : peer }).use(await webModule());
  let cookie = "";
  const request = (path: string, init: RequestInit = {}) =>
    app.handle(new Request(config.appUrl + path, init));
  const call = (path: string, init: RequestInit = {}) =>
    request(path, { ...init, headers: { cookie, ...init.headers } });
  const json = (body: unknown): RequestInit => ({
    method: "POST",
    headers: { "content-type": "application/json", origin: config.appUrl },
    body: JSON.stringify(body),
  });
  const signup = await request(
    "/api/auth/sign-up/email",
    json({
      name: "Owner",
      email: "owner@example.test",
      password: crypto.randomUUID(),
    }),
  );
  expect(signup.status).toBe(200);
  cookie = signup.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  expect(cookie).toContain("mizu.session_token");
  const me = await (await call("/api/me")).json();
  const sessionResponse = await call("/api/auth/get-session");
  expect(sessionResponse.status).toBe(200);
  expect((await sessionResponse.json()).user.id).toBe(me.user.id);
  const organizations = await call("/api/auth/organization/list");
  expect(organizations.status).toBe(200);
  expect((await organizations.json())[0].id).toBe(me.teams[0].id);
  const team = me.teams[0];
  const created = await call(
    "/api/sites",
    json({ teamId: team.id, domain: "modules.test", timezone: "UTC" }),
  );
  expect(created.status).toBe(200);
  const site = await created.json();
  return {
    app,
    db,
    directory,
    receipts,
    botReceipts,
    bots,
    queue,
    upstream,
    queries,
    request,
    call,
    json,
    site,
    team,
    async close() {
      await imports.dispatch();
      await imports.close();
      await upstream.stop(true);
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('site details enforce host policy before queueing, separate identities and gate client revenue', async () => {
  const f = await fixture();
  try {
    const path=`/api/sites/${f.site.id}/settings`;
    const event = (host: string, origin: string | undefined = 'https://'+host) => f.request('/api/event', {
      method:'POST',headers:{'content-type':'application/json',...(origin?{origin}:{})},
      body:JSON.stringify({n:'Purchase',d:f.site.domain,u:'https://'+host+'/checkout',revenue:{amount:'29.00',currency:'USD'}}),
    });
    expect((await event('modules.test')).status).toBe(202);
    expect(f.receipts.at(-1)!.revenue).toBeNull();
    const first = f.receipts.at(-1)!.visitorId;
    // Plausible hashes the registrable root domain: subdomains share, other roots stay separate.
    await event('shop.modules.test');
    expect(f.receipts.at(-1)!.visitorId).toBe(first);
    await event('other.test');
    expect(f.receipts.at(-1)!.visitorId).not.toBe(first);
    const saved = await f.call(path+'/details',{...f.json({name:'Commerce',allowAllDomains:false,allowedDomains:['https://modules.test','*.modules.test'],crossDomain:true,clientRevenue:true}),method:'PUT'});
    expect(saved.status).toBe(200);
    expect((await saved.json()).site.name).toBe('Commerce');
    const prefs=await(await f.call(path)).json();
    expect(prefs.preferences.allowedDomains).toEqual(['modules.test','*.modules.test']);
    await event('shop.modules.test');
    expect(f.receipts.at(-1)!.visitorId).toBe(first);
    expect(f.receipts.at(-1)!.revenue).toEqual({amount:'29.00',currency:'USD'});
    for(const [host,origin] of [['evilmodules.test','https://evilmodules.test'],['modules.test','https://evil.test'],['modules.test.evil.test','https://modules.test.evil.test']]) {
      const before=f.receipts.length,response=await event(host!,origin);
      expect(response.headers.get('x-plausible-dropped')).toBe('1');expect(f.receipts.length).toBe(before);
    }
    const before=f.receipts.length;
    await event('modules.test','null'); // Electron uses its configured synthetic HTTPS host.
    expect(f.receipts.length).toBe(before+1);
    const invalid=await f.call(path+'/details',{...f.json({name:'Not saved',allowedDomains:['https://example.test/private']}),method:'PUT'});
    expect(invalid.status).toBe(400);expect((await(await f.call(path)).json()).site.name).toBe('Commerce');
    for(const bad of [[],['*.test/path'],['a.test@evil.test'],['https://'],['evil.test:80']]) expect((await f.call(path+'/preferences',{...f.json({allowAllDomains:false,allowedDomains:bad}),method:'PUT'})).status).toBe(400);
    expect((await f.request(path+'/details',{...f.json({name:'Attacker'}),method:'PUT'})).status).toBe(401);
  } finally {await f.close();}
});

test('data-center drops are a site setting and every intake request logs its outcome without IP or User-Agent', async () => {
  const f = await fixture();
  const lines: string[] = [], log = console.log;
  console.log = (line: unknown) => { lines.push(String(line)); };
  try {
    const event = (headers: Record<string, string> = {}, body: object = {}) => f.request('/api/event', {
      ...f.json({n: 'pageview', d: f.site.domain, u: 'https://modules.test/', ...body}),
      headers: {'content-type': 'application/json', origin: 'https://modules.test', 'user-agent': 'Mozilla/5.0 Chrome/129.0 Safari/537.36', 'x-request-id': 'req-1', 'cf-ray': '8f2a-SIN', ...headers},
    });
    const aws = {'x-forwarded-for': '3.5.140.2, 10.0.0.1'};
    expect((await event(aws)).headers.get('x-plausible-dropped')).toBeNull();
    const saved = await f.call(`/api/sites/${f.site.id}/settings/preferences`, {...f.json({excludeDatacenters: true}), method: 'PUT'});
    expect((await saved.json()).excludeDatacenters ?? true).toBe(true);
    expect((await event(aws)).headers.get('x-plausible-dropped')).toBe('1');
    expect(f.botReceipts.at(-1)!.bot).toBe('Data center network');
    expect((await event({'x-forwarded-for': '73.15.1.1'})).headers.get('x-plausible-dropped')).toBeNull();
    await event({}, {d: 'unknown.test'});
    await event({}, {r: 'https://semalt.com/'});
    expect((await event({}, {n: ''})).status).toBe(400);
    const entries = lines.filter(line => line.includes('"event":"intake"')).map(line => JSON.parse(line));
    expect(entries.map(e => e.outcome)).toEqual(['enqueued', 'datacenter', 'enqueued', 'unknown_site', 'spam_referrer', 'invalid']);
    expect(entries[0]).toMatchObject({requestId: 'req-1', ray: '8f2a-SIN', status: 202, name: 'pageview'});
    expect(entries[0].receipts).toEqual([f.receipts[0]!.id]);
    expect(entries.at(-1)).toMatchObject({status: 400});
    for (const line of lines) for (const secret of ['3.5.140.2', '73.15.1.1', 'Mozilla', 'modules.test', 'semalt']) expect(line).not.toContain(secret);
  } finally { console.log = log; await f.close(); }
});

test('GEO_HEADERS takes the visitor location and address from the named edge only', async () => {
  const previous = process.env.GEO_HEADERS;
  process.env.GEO_HEADERS = 'berth,cloudflare';
  const f = await fixture();
  try {
    const event = (headers: Record<string, string>) => f.request('/api/event', {
      ...f.json({n: 'pageview', d: f.site.domain, u: 'https://modules.test/'}),
      headers: {'content-type': 'application/json', origin: 'https://modules.test', 'user-agent': 'Mozilla/5.0 Chrome/129.0 Safari/537.36', ...headers},
    });
    expect((await event({'x-berth-client-country': 'SG', 'x-berth-client-ip': '203.0.113.8', 'cf-ipcountry': 'US', 'cf-ipcity': 'Ashburn'})).status).toBe(202);
    expect((await event({'cf-ipcountry': 'US', 'cf-region-code': 'VA', 'cf-region': 'Virginia', 'cf-ipcity': 'Ashburn', 'x-vercel-ip-country': 'JP'})).status).toBe(202);
    expect((await event({'x-vercel-ip-country': 'JP'})).status).toBe(202);
    expect(f.receipts.map(r => [r.country, r.region, r.regionCode ?? '', r.city])).toEqual([
      ['SG', '', '', ''], ['US', 'Virginia', 'US-VA', 'Ashburn'], ['', '', '', ''],
    ]);
    // The Berth address identifies the visitor: same address, same visitor, whatever cf-connecting-ip says.
    await event({'x-berth-client-ip': '203.0.113.8', 'cf-connecting-ip': '198.51.100.1'});
    expect(f.receipts.at(-1)!.visitorId).toBe(f.receipts[0]!.visitorId);
  } finally {
    if (previous === undefined) delete process.env.GEO_HEADERS; else process.env.GEO_HEADERS = previous;
    await f.close();
  }
});

/** Set environment variables for one test; the returned function restores them. */
function withEnv(values: Record<string, string>) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  return () => { for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value; };
}
const trustUA = 'Mozilla/5.0 Chrome/129.0 Safari/537.36';
const trustEvent = (domain: string, headers: Record<string, string>): RequestInit => ({
  method: 'POST', body: JSON.stringify({n: 'pageview', d: domain, u: 'https://modules.test/'}),
  headers: {'content-type': 'application/json', origin: 'https://modules.test', 'user-agent': trustUA, ...headers},
});

test('TRUSTED_PROXIES honours forwarding and location headers only from a trusted peer', async () => {
  const restore = withEnv({TRUSTED_PROXIES: 'loopback, cloudflare, 10.0.0.0/8', GEO_HEADERS: 'cloudflare'});
  let peer = '127.0.0.1';
  const f = await fixture(undefined, {getPeer: () => peer});
  try {
    const expected = (ip: string) => visitorId(f.db.salts(Date.now())[0], f.site.domain, ip, trustUA);
    const event = async (from: string, headers: Record<string, string>) => {
      peer = from;
      expect((await f.request('/api/event', trustEvent(f.site.domain, headers))).status).toBe(202);
      return f.receipts.at(-1)!;
    };
    // Cloudflare, then a local proxy: at the Cloudflare hop, Cloudflare's CF-Connecting-IP, not the chain left of it.
    let receipt = await event('127.0.0.1', {'x-forwarded-for': '198.51.100.1, 203.0.113.5, 172.70.1.1', 'cf-connecting-ip': '198.51.100.3', 'cf-ipcountry': 'US', 'cf-ipcity': 'Ashburn'});
    expect([receipt.visitorId, receipt.country, receipt.city]).toEqual([expected('198.51.100.3'), 'US', 'Ashburn']);
    // A client reaching the local proxy directly, bypassing Cloudflare, with forged Cloudflare headers:
    // its own address and no Cloudflare location (the hop that saw it is not Cloudflare).
    receipt = await event('127.0.0.1', {'x-forwarded-for': '198.51.100.66', 'cf-connecting-ip': '198.51.100.3', 'x-plausible-ip': '6.6.6.6', 'cf-ipcountry': 'KP', 'cf-ipcity': 'Pyongyang'});
    expect([receipt.visitorId, receipt.country, receipt.city]).toEqual([expected('198.51.100.66'), '', '']);
    // Through Cloudflare, nginx overwriting X-Forwarded-For: a client-sent X-Plausible-IP is ignored.
    receipt = await event('127.0.0.1', {'x-forwarded-for': '172.70.1.1', 'cf-connecting-ip': '203.0.113.5', 'x-plausible-ip': '6.6.6.6', 'cf-ipcountry': 'US'});
    expect([receipt.visitorId, receipt.country]).toEqual([expected('203.0.113.5'), 'US']);
    // Another customer's Worker: Cloudflare names it by its Workers address, and its location is not read.
    receipt = await event('127.0.0.1', {'x-forwarded-for': '6.6.6.6, 104.16.1.1', 'cf-connecting-ip': '2a06:98c0:3600::103', 'cf-ipcountry': 'KP'});
    expect([receipt.visitorId, receipt.country]).toEqual([expected('2a06:98c0:3600::103'), '']);
    // An untrusted peer forging every header, internal relay headers included: its own address, no edge location.
    receipt = await event('203.0.113.9', {'x-forwarded-for': '10.0.0.5', 'x-plausible-ip': '198.51.100.2', 'cf-connecting-ip': '198.51.100.3',
      forwarded: 'for=198.51.100.4', 'cf-ipcountry': 'US', 'x-evumi-handoff-peer': '10.0.0.1', 'x-evumi-gateway-peer': '10.0.0.1'});
    expect([receipt.visitorId, receipt.country]).toEqual([expected('203.0.113.9'), '']);
    // IPv4-mapped trusted peer, IPv6 visitor; directly from Cloudflare's IPv6 edge.
    receipt = await event('::ffff:10.1.2.3', {'x-forwarded-for': '2001:db8::7, 10.0.0.2'});
    expect(receipt.visitorId).toBe(expected('2001:db8::7'));
    receipt = await event('2606:4700::1', {'x-forwarded-for': '203.0.113.6', 'cf-connecting-ip': '203.0.113.6', 'cf-ipcountry': 'JP'});
    expect([receipt.visitorId, receipt.country]).toEqual([expected('203.0.113.6'), 'JP']);
    // An IPv6 zone ID in a forwarding header is not an address and does not fail the request.
    receipt = await event('127.0.0.1', {forwarded: 'for="[fe80::1%eth0]"'});
    expect(receipt.visitorId).toBe(expected('127.0.0.1'));
    // Authentication rate limits use the same walk, whatever TRUST_PROXY says.
    const authIP = (from: string, xff: string) => trustedAuthHeaders(new Request('http://localhost:8787/api/auth/sign-in/email', {headers: {'x-forwarded-for': xff, 'x-evumi-client-ip': '198.51.100.99'}}),
      {config: {trustProxy: false} as ServerConfig, getPeer: () => from}).get('x-evumi-client-ip');
    expect(authIP('10.0.0.1', '198.51.100.1, 203.0.113.5')).toBe('203.0.113.5');
    expect(authIP('203.0.113.9', '198.51.100.1')).toBe('203.0.113.9');
    expect(await (await f.request('/health/ready')).json()).toMatchObject({
      status: 'ready', geolocationHeaders: ['cloudflare'], trustedProxies: {keywords: ['loopback', 'cloudflare'], customRanges: 1},
    });
  } finally {
    restore();
    await f.close();
  }
});

test('without TRUSTED_PROXIES readiness reports none and collection keeps Plausible order', async () => {
  const restore = withEnv({TRUSTED_PROXIES: ''});
  const f = await fixture(undefined, {getPeer: () => '203.0.113.9'});
  try {
    expect((await (await f.request('/health/ready')).json()).trustedProxies).toBeNull();
    expect((await f.request('/api/event', trustEvent(f.site.domain, {'x-forwarded-for': '198.51.100.1'}))).status).toBe(202);
    expect(f.receipts.at(-1)!.visitorId).toBe(visitorId(f.db.salts(Date.now())[0], f.site.domain, '198.51.100.1', trustUA));
  } finally {
    restore();
    await f.close();
  }
});

test('an invalid TRUSTED_PROXIES entry stops the app before it listens', async () => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'app.ts')], {
    env: {...process.env, TRUSTED_PROXIES: 'loopback,10.0.0.0/33', BETTER_AUTH_SECRET: 'x'.repeat(32), INTERNAL_API_SECRET: 'y'.repeat(32),
      EVUMI_OWNERSHIP: '', EVUMI_HANDOFF: '', PORT: '0', SQLITE_PATH: ':memory:', REDIS_URL: 'redis://127.0.0.1:9/0'},
    stdout: 'pipe', stderr: 'pipe',
  });
  expect(await child.exited).not.toBe(0);
  expect(await new Response(child.stderr).text()).toContain('TRUSTED_PROXIES: invalid entry "10.0.0.0/33"');
});

test('a partial or invalid OIDC configuration stops the app before it listens', async () => {
  for (const [oidc, expected] of [[{OIDC_ONLY: 'true'}, 'OIDC_ISSUER is required'], [{OIDC_ISSUER: 'http://idp.example.test', OIDC_CLIENT_ID: 'id', OIDC_CLIENT_SECRET: 'leaked-secret-value'}, 'must use https']] as const) {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, 'app.ts')], {
      env: {...process.env, ...oidc, BETTER_AUTH_SECRET: 'x'.repeat(32), INTERNAL_API_SECRET: 'y'.repeat(32),
        EVUMI_OWNERSHIP: '', EVUMI_HANDOFF: '', PORT: '0', SQLITE_PATH: ':memory:', REDIS_URL: 'redis://127.0.0.1:9/0'},
      stdout: 'pipe', stderr: 'pipe',
    });
    expect(await child.exited).not.toBe(0);
    const stderr = await new Response(child.stderr).text();
    expect(stderr).toContain('Invalid OpenID Connect configuration');
    expect(stderr).toContain(expected);
    expect(stderr).not.toContain('leaked-secret-value');
  }
});

test('an invalid HTTP_IDLE_TIMEOUT_SECONDS stops the app before it listens', async () => {
  for (const bad of ['0', '256', 'fast']) {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, 'app.ts')], {
      env: {...process.env, HTTP_IDLE_TIMEOUT_SECONDS: bad, BETTER_AUTH_SECRET: 'x'.repeat(32), INTERNAL_API_SECRET: 'y'.repeat(32),
        EVUMI_OWNERSHIP: '', EVUMI_HANDOFF: '', PORT: '0', SQLITE_PATH: ':memory:', REDIS_URL: 'redis://127.0.0.1:9/0'},
      stdout: 'pipe', stderr: 'pipe',
    });
    expect(await child.exited).not.toBe(0);
    expect(await new Response(child.stderr).text()).toContain('HTTP_IDLE_TIMEOUT_SECONDS must be an integer between 1 and 255');
  }
});

test('readiness and the public configuration report single sign-on without secrets', async () => {
  let port = 0;
  const idp = Bun.serve({port: 0, hostname: '127.0.0.1', fetch(request): Response {
    const base = `http://127.0.0.1:${port}`;
    return new URL(request.url).pathname === '/.well-known/openid-configuration'
      ? Response.json({issuer: base, authorization_endpoint: base + '/authorize', token_endpoint: base + '/token', jwks_uri: base + '/jwks', id_token_signing_alg_values_supported: ['RS256']})
      : new Response('not found', {status: 404});
  }});
  port = idp.port!;
  const restore = withEnv({OIDC_ISSUER: `http://127.0.0.1:${idp.port}`, OIDC_CLIENT_ID: 'evumi', OIDC_CLIENT_SECRET: 'super-secret-client-secret', OIDC_NAME: 'Corp SSO'});
  let f: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    f = await fixture();
    const ready = await f.request('/health/ready'), body = await ready.text();
    expect(JSON.parse(body).sso).toEqual({configured: true, ready: true, only: false});
    const config = await (await f.request('/api/public-config')).text();
    expect(JSON.parse(config).sso).toEqual({name: 'Corp SSO', only: false, available: true});
    for (const text of [body, config]) { expect(text).not.toContain('super-secret-client-secret'); expect(text).not.toContain(String(idp.port)); }
  } finally {
    restore();
    await f?.close();
    idp.stop(true);
  }
});

test('a relayed request keeps the trust decision on the original client-facing peer, which clients cannot forge', async () => {
  const secret = 'isolated-fixture-secret-at-least-32-characters';
  for (const [trusted, cases] of [
    // The sibling's own address (loopback here) is trusted; the original peer decides.
    ['loopback', [
      {via: 'sibling', peer: '198.51.100.1', headers: {'x-forwarded-for': '203.0.113.5', 'x-vercel-ip-country': 'US'}, ip: '198.51.100.1', country: ''},
      {via: 'sibling', peer: '', headers: {'x-forwarded-for': '203.0.113.5'}, ip: 'unknown', country: ''},
      {via: 'client', headers: {'x-forwarded-for': '203.0.113.5', 'x-vercel-ip-country': 'US'}, ip: '203.0.113.5', country: 'US'},
    ]],
    // The connecting client (loopback here) is untrusted and cannot claim a trusted original peer.
    ['10.0.0.0/8', [
      {via: 'client', headers: {'x-evumi-handoff-peer': '10.0.0.1', 'x-forwarded-for': '203.0.113.5', 'x-vercel-ip-country': 'US'}, ip: '127.0.0.1', country: ''},
      {via: 'client', headers: {'x-evumi-handoff-auth': secret.replace('isolated', 'forged-xx'), 'x-evumi-handoff-peer': '10.0.0.1', 'x-forwarded-for': '203.0.113.5'}, ip: '127.0.0.1', country: ''},
      {via: 'client', headers: {'x-evumi-gateway-peer': '10.0.0.1', 'x-forwarded-for': '203.0.113.5'}, ip: '127.0.0.1', country: ''},
      {via: 'sibling', peer: '10.0.0.1', headers: {'x-forwarded-for': '203.0.113.5', 'x-vercel-ip-country': 'US'}, ip: '203.0.113.5', country: 'US'},
    ]],
  ] as [string, {via: 'sibling' | 'client'; peer?: string; headers: Record<string, string>; ip: string; country: string}[]][]) {
    const restore = withEnv({TRUSTED_PROXIES: trusted, GEO_HEADERS: 'vercel'});
    const peers = new WeakMap<Request, string>();
    const f = await fixture(undefined, {getPeer: request => peers.get(request)});
    const directory = mkdtempSync(join(tmpdir(), 'evumi-trust-relay-'));
    const deployment = serveWithHandoff({directory, port: 0, hostname: '127.0.0.1', advertiseHost: '127.0.0.1', secret,
      compatibility: 'trust-relay', bootstrap: true, log: () => {}}, () => ({
      async open() {},
      fetch(request, peer) { peers.set(request, peer ?? ''); return f.app.handle(request); },
      async close() {},
    }));
    try {
      await deployment.ready;
      for (const c of cases) {
        // A sibling replica relays with the shared secret and names the peer it saw.
        const relay: Record<string, string> = c.via === 'sibling' ? {'x-evumi-handoff-auth': secret, 'x-evumi-handoff-peer': c.peer ?? '', 'x-evumi-handoff-hop': '1'} : {};
        const response = await fetch(new URL('/api/event', deployment.owner.url), trustEvent(f.site.domain, {...c.headers, ...relay}));
        expect([trusted, c, response.status]).toEqual([trusted, c, 202]);
        const receipt = f.receipts.at(-1)!;
        expect([trusted, c, receipt.visitorId, receipt.country]).toEqual([trusted, c, visitorId(f.db.salts(Date.now())[0], f.site.domain, c.ip, trustUA), c.country]);
      }
    } finally {
      restore();
      await deployment.close().catch(() => deployment.server.stop(true));
      rmSync(directory, {recursive: true, force: true});
      await f.close();
    }
  }
});

test("CE hostname policy drops humans and bots before queueing without widening CORS or native access", async () => {
  const f = await fixture();
  try {
    const path = `/api/sites/${f.site.id}/settings/preferences`;
    const save = (value: object) => f.call(path, {...f.json(value), method: "PUT"});
    const event = (host: string, origin: string, bot = false) => f.request('/api/event', {
      ...f.json({n: "pageview", d: f.site.domain, u: `https://${host}/`}),
      headers: {'content-type':'application/json', origin, 'user-agent': bot ? 'Googlebot/2.1' : 'Mozilla/5.0 Chrome/129.0 Safari/537.36'},
    });
    expect((await save({allowedHostnames: ['modules.test', 'app*.modules.test'], allowAllDomains: false, allowedDomains: ['modules.test', '*.modules.test']})).status).toBe(200);
    for (const [host, origin] of [['modules.test', 'https://modules.test'], ['www.modules.test', 'https://www.modules.test'], ['app-prod.modules.test', 'null']])
      expect((await event(host!, origin!)).headers.get('x-plausible-dropped')).toBeNull();
    expect(f.receipts).toHaveLength(3);
    for (const [host, origin] of [['evil.test', 'null'], ['modules.test', 'https://evil.test'], ['shop.modules.test', 'https://shop.modules.test'], ['www.www.modules.test', 'null']])
      for (const bot of [false, true]) expect((await event(host!, origin!, bot)).headers.get('x-plausible-dropped')).toBe('1');
    expect(f.receipts).toHaveLength(3);
    expect(f.botReceipts).toHaveLength(0);
    expect((await save({allowedHostnames: []})).status).toBe(200);
    expect((await event('modules.test', 'null')).headers.get('x-plausible-dropped')).toBe('1');
    expect((await save({allowedHostnames: null})).status).toBe(200);
    expect((await event('shop.modules.test', 'null')).headers.get('x-plausible-dropped')).toBeNull();
    expect(f.receipts).toHaveLength(4);
  } finally {await f.close();}
});

test("integration skill is site scoped, follows saved configuration, and downloads the same credential-free artifact", async () => {
  const f = await fixture();
  try {
    const path = `/api/sites/${f.site.id}/settings/integration-skill`;
    for (const suffix of ["", "/download"]) expect((await f.request(path + suffix)).status).toBe(401);
    const signup = await f.request("/api/auth/sign-up/email", f.json({ name: "Other", email: "other@example.test", password: crypto.randomUUID() }));
    expect(signup.status).toBe(200);
    const otherCookie = signup.headers.getSetCookie().map(v => v.split(";")[0]).join("; ");
    for (const suffix of ["", "/download"]) expect((await f.request(path + suffix, { headers: { cookie: otherCookie } })).status).toBe(404);
    const initial = await (await f.call(path)).json();
    const context = (markdown: string) => JSON.parse(markdown.match(/```json\n([\s\S]+?)\n```/)![1]!);
    expect(context(initial.markdown).trackerOptions.identity).toBe("cookieless");
    const prefs = await f.call(`/api/sites/${f.site.id}/settings/preferences`, { ...f.json({ visitorIdentity: "browser", trackerFeatures: ["outbound-links"], allowAllDomains: false, allowedDomains: [f.site.domain], blockedIPs: ["203.0.113.77"], collectionEnabled: false }), method: "PUT" });
    expect(prefs.status).toBe(200);
    const response = await f.call(path, { headers: { host: "untrusted.test", "x-forwarded-host": "untrusted.test" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const skill = await response.json(), config = context(skill.markdown);
    expect(config).toMatchObject({ siteId: f.site.id, domain: f.site.domain, timezone: "UTC", collectionEnabled: false, allowAllDomains: false, allowedDomains: [f.site.domain], mcpEndpoint: "http://localhost:8787/api/mcp", trackerOptions: { identity: "browser", apiHost: "http://localhost:8787", outboundLinks: true, fileDownloads: false } });
    expect("formSubmissions" in config.trackerOptions).toBe(false);
    expect(config.sdkPackage).toBe(`@evumi/tracker@${config.sdkVersion}`);
    expect(config.teamId).toBe(f.site.teamId);
    expect(config.teamNotificationsUrl).toBe(`http://localhost:8787/teams/${f.site.teamId}/settings/notifications`);
    expect(config.sdkRegistry).toBe("https://registry.npmjs.org");
    expect(config.sdkInstallUrl).toBe(`http://localhost:8787/sdk/evumi-tracker-${config.sdkVersion}.tgz`);
    expect(config.legacyScriptUrl).toBe("http://localhost:8787/js/script.outbound-links.js");
    expect(Object.keys(config).sort()).toEqual(["siteId", "teamId", "teamNotificationsUrl", "domain", "timezone", "sdkVersion", "sdkPackage", "sdkRegistry", "sdkInstallUrl", "eventEndpoint", "mcpEndpoint", "legacyScriptUrl", "trackerOptions", "collectionEnabled", "allowAllDomains", "allowedDomains", "crossDomain", "clientRevenue"].sort());
    expect(skill.markdown).not.toContain("203.0.113.77");
    expect(skill.markdown).not.toContain("owner@example.test");
    expect(skill.markdown).not.toContain("EVUMI_CONTEXT_");
    const download = await f.call(path + "/download");
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toContain("text/markdown");
    expect(download.headers.get("content-disposition")).toBe('attachment; filename="SKILL.md"');
    expect(download.headers.get("cache-control")).toBe("private, no-store");
    expect(await download.text()).toBe(skill.markdown);
  } finally { await f.close(); }
});

test("nested module session guards protect private routes without leaking into collection, auth, or Bearer APIs", async () => {
  const f = await fixture();
  try {
    for (const path of [
      "/api/me",
      `/api/teams/${f.team.id}/api-keys`,
      ...[
        "settings",
        "goals",
        "funnels",
        "google",
        "imports",
        "ce-imports",
      ].map((name) => `/api/sites/${f.site.id}/${name}`),
    ]) {
      const response = await f.request(path);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "Please sign in" });
    }
    expect((await f.request("/health/ready")).status).toBe(200);
    expect(await (await f.request("/api/public-config")).json()).toEqual({
      allowSignup: true, emailOtp: false, selfTrackingDomain: null, sso: null,
    });
    for (const path of [
      "/api/v1/sites",
      "/api/v1/stats/aggregate?site_id=modules.test",
    ]) {
      const response = await f.call(path);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "Invalid API key" });
    }
    const input = {
      n: "pageview",
      d: "modules.test",
      u: "https://modules.test/docs",
    };
    const event = await f.request("/api/event", {
      method: "POST",
      headers: { origin: "https://modules.test", "content-type": "text/plain" },
      body: JSON.stringify(input),
    });
    expect(event.status).toBe(202);
    expect(event.headers.get("access-control-allow-origin")).toBe("*");
    expect(f.receipts).toHaveLength(1);
    expect(f.receipts[0]!.siteId).toBe(f.site.id);
    const invalid = await f.request("/api/event", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{",
    });
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get("access-control-allow-origin")).toBe("*");
    expect((await f.request("/api/event", { method: "OPTIONS" })).status).toBe(
      204,
    );
  } finally {
    await f.close();
  }
});

test("origin and tenant checks survive module composition, including goals, settings and reports", async () => {
  const f = await fixture();
  try {
    const path = `/api/sites/${f.site.id}`;
    const body = { name: "Signup", kind: "event", value: "Signup" };
    const forbidden = await f.call(path + "/goals", {
      ...f.json(body),
      headers: {
        "content-type": "application/json",
        origin: "https://foreign.test",
      },
    });
    expect(forbidden.status).toBe(403);
    const saved = await f.call(path + "/goals", f.json(body));
    expect(saved.status).toBe(200);
    const goals = await (await f.call(path + "/goals")).json();
    expect(goals.map((goal: { name: string }) => goal.name)).toEqual([
      "Signup",
    ]);
    const settings = await (await f.call(path + "/settings")).json();
    expect(settings.canManage).toBe(true);
    expect(settings.site.id).toBe(f.site.id);
    const before = f.queries.length;
    const scope = {
      report: "overview",
      start: Date.now() - 86400000,
      end: Date.now(),
      teamId: "forged-team",
      siteId: "forged-site",
    };
    expect((await f.call(path + "/report", f.json(scope))).status).toBe(200);
    expect(f.queries.at(-1)).toMatchObject({
      path: "/overview",
      body: { teamId: f.team.id, siteId: f.site.id, timezone: "UTC" },
    });
    expect(
      (await f.call("/api/sites/not-owned/report", f.json(scope))).status,
    ).toBe(404);
    expect(f.queries).toHaveLength(before + 1);
    const breakdown = { ...scope, report: "breakdown", dimension: "browser", search: "Chrome", offset: 100, limit: 100, sort: "visitDuration", direction: "asc" };
    expect((await f.call(path + "/report", f.json(breakdown))).status).toBe(200);
    expect(f.queries.at(-1)).toMatchObject({ path: "/breakdown", body: {
      teamId: f.team.id, siteId: f.site.id, timezone: "UTC", search: "Chrome", offset: 100, limit: 100, sort: "visitDuration", direction: "asc",
    } });
    const queryCount = f.queries.length;
    for (const invalid of [{ sort: "unknown" }, { direction: "sideways" }, { dimension: "event", sort: "bounceRate" }])
      expect((await f.call(path + "/report", f.json({ ...breakdown, ...invalid }))).status).toBe(400);
    expect(f.queries).toHaveLength(queryCount);
    const invalid = await f.call(path + "/goals", { ...f.json({}), body: "{" });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: "Invalid request" });
    expect((await f.request("/api/not-registered")).status).toBe(404);
  } finally {
    await f.close();
  }
});

test("card report routes fix the resource and tenant, and dispatch exactly one bounded query", async () => {
  const f = await fixture(path => path === "/properties" ? ["plan"] : { received: true });
  try {
    const base = `/api/sites/${f.site.id}`, end = Date.now(), filters = [{ dimension: "source", operator: "is", values: ["Google"] }];
    const scope = { start: end - 3600000, end, filters, teamId: "forged-team", siteId: "forged-site", timezone: "Asia/Tokyo", report: "bots", dimension: "event" };
    expect((await f.request(base + "/reports/overview", f.json(scope))).status).toBe(401);
    expect((await f.call("/api/sites/not-owned/reports/overview", f.json(scope))).status).toBe(404);
    expect((await f.request(base + "/reports/metrics", f.json(scope))).status).toBe(401);
    expect((await f.call("/api/sites/not-owned/reports/metrics", f.json(scope))).status).toBe(404);
    expect(f.queries).toHaveLength(0);
    const cards = [
      ["/reports/overview", "/overview-card", {}],
      ["/reports/metrics", "/overview-totals", {}],
      ["/reports/goals", "/goals", {}],
      ["/reports/properties", "/properties", {}],
      ["/reports/property-values", "/breakdown", { property: "plan" }],
      ["/reports/explore", "/explore", { journey: { direction: "forward", path: [] } }],
      ["/reports/funnel", "/funnel", { definition: { steps: [] } }],
      ["/reports/bots", "/bots", { filters: [] }],
      ["/reports/sessions/timeline", "/session-timeline", { sessionId: "session-1" }],
    ] as const;
    for (const [path, upstream, extra] of cards) {
      const before = f.queries.length;
      expect((await f.call(base + path, f.json({ ...scope, ...extra }))).status).toBe(200);
      expect(f.queries).toHaveLength(before + 1);
      expect(f.queries.at(-1)).toMatchObject({ path: upstream, body: {
        teamId: f.team.id, siteId: f.site.id, timezone: "UTC", start: scope.start, end,
      } });
    }
    for (const [dimension, path] of Object.entries(breakdownCardPaths)) {
      const before = f.queries.length;
      expect((await f.call(base + path, f.json({ ...scope, limit: 7, offset: 14, search: "abc" }))).status).toBe(200);
      expect(f.queries).toHaveLength(before + 1);
      expect(f.queries.at(-1)).toMatchObject({ path: "/breakdown", body: {
        dimension, filters, limit: 7, offset: 14, search: "abc", teamId: f.team.id, siteId: f.site.id, timezone: "UTC",
      } });
    }
    expect((await f.call(base + "/reports/property-values", f.json({ ...scope, property: " plan " }))).status).toBe(200);
    expect(f.queries.at(-1)).toMatchObject({ path: "/breakdown", body: { dimension: "prop: plan " } });
    for (const [path, kind] of [["pages/details", "pages"], ["events/details", "events"], ["sessions/details", "sessions"], ["realtime/activity", "realtime"]]) {
      const before = f.queries.length;
      expect((await f.call(base + "/reports/" + path, f.json({ ...scope, options: { kind: "forged", limit: 8, offset: 16 } }))).status).toBe(200);
      expect(f.queries).toHaveLength(before + 1);
      expect(f.queries.at(-1)).toMatchObject({ path: "/details", body: { options: { kind, limit: 8, offset: 16 } } });
    }
    expect((await f.call(base + "/reports/pages/details", f.json({ ...scope, search: "path", limit: 9, offset: 18, sort: "visitors", direction: "asc", options: { kind: "sessions", limit: 100 } }))).status).toBe(200);
    expect(f.queries.at(-1)).toMatchObject({ path: "/details", body: { options: { kind: "pages", search: "path", limit: 9, offset: 18, sort: "visitors", direction: "asc" } } });
    const before = f.queries.length, calledAt = Date.now();
    expect((await f.call(base + "/reports/current-visitors", f.json({ ...scope, start: 0, includeImported: true }))).status).toBe(200);
    expect(f.queries).toHaveLength(before + 1);
    const current = f.queries.at(-1) as { path: string; body: { start: number; end: number } };
    expect(current).toMatchObject({ path: "/current-visitors", body: { includeImported: false, interval: "minute", filters } });
    // The client's range is ignored: current visitors always end at the server's clock.
    expect(current.body.end).toBeGreaterThanOrEqual(calledAt);
    expect(current.body.end).toBeLessThanOrEqual(Date.now());
    expect(current.body.start).toBe(current.body.end - 300000);
  } finally { await f.close(); }
});

test("card report routes reject invalid bounds and forged goal definitions before querying", async () => {
  const f = await fixture();
  try {
    const base = `/api/sites/${f.site.id}`, scope = { start: 1, end: 1000000 };
    for (const input of [{ limit: 0 }, { limit: 101 }, { offset: -1 }, { offset: 100001 }, { offset: 1.5 }, { limit: "9" }, { search: 42 }, { search: "x".repeat(2001) }, { sort: "sql" }, { direction: "sideways" }])
      expect((await f.call(base + "/reports/sources", f.json({ ...scope, ...input }))).status).toBe(400);
    expect((await f.call(base + "/reports/countries", f.json({ ...scope, limit: 251 }))).status).toBe(400);
    expect((await f.call(base + "/reports/events", f.json({ ...scope, sort: "bounceRate" }))).status).toBe(400);
    for (const options of [{ limit: 101 }, { offset: -1 }, { search: "x".repeat(501) }, { sort: "startedAt" }, { direction: "sideways" }])
      expect((await f.call(base + "/reports/pages/details", f.json({ ...scope, options }))).status).toBe(400);
    expect((await f.call(base + "/reports/pages/details", f.json({ ...scope, limit: 101 }))).status).toBe(400);
    expect((await f.call(base + "/reports/property-values", f.json(scope))).status).toBe(400);
    expect((await f.call(base + "/reports/property-values", f.json({ ...scope, property: "x".repeat(201) }))).status).toBe(400);
    expect((await f.call(base + "/reports/sessions/timeline", f.json(scope))).status).toBe(400);
    expect((await f.call(base + "/reports/current-visitors", f.json({ filters: "invalid" }))).status).toBe(400);
    expect((await f.call(base + "/report", f.json({ ...scope, report: "unknown", dimension: "source" }))).status).toBe(400);
    expect((await f.call(base + "/reports/overview", f.json({ ...scope,
      filters: [{ dimension: "goal", operator: "is", values: ["forged"] }],
      goalDefinitions: [{ id: "forged", name: "Forged", kind: "event", value: "Signup" }],
    }))).status).toBe(404);
    expect((await f.call(base + "/reports/metrics", f.json({ ...scope, end: scope.start }))).status).toBe(400);
    expect((await f.call(base + "/reports/metrics", f.json({ ...scope,
      filters: [{ dimension: "goal", operator: "is", values: ["forged"] }],
      goalDefinitions: [{ id: "forged", name: "Forged", kind: "event", value: "Signup" }],
    }))).status).toBe(404);
    expect(f.queries).toHaveLength(0);
  } finally { await f.close(); }
});

test("card APIs retain public restrictions and mask paths without trusting body selectors", async () => {
  const f = await fixture((path, body) => path === "/overview-totals" ? { visitors: 12, history: { source: "https://modules.test/private-path" } } : path === "/overview-card" ? { visitors: 12, series: [] } : {
    rows: [{ name: body.dimension === "hostname" ? "modules.test" : "/private-path", visitors: 5 }],
  });
  try {
    const base = `/api/sites/${f.site.id}`, scope = { start: 1, end: 1000000 };
    const policy = defaultPublicSettings();
    policy.hideName = true; policy.hidePaths = true; policy.sections.sources = false; policy.sections.realtime = false;
    expect((await f.call(base + "/settings/visibility", { ...f.json({ isPublic: true, publicSettings: policy }), method: "PUT" })).status).toBe(200);
    const read = (path: string, extra: object = {}) => f.request(base + path, f.json({ ...scope, ...extra }));
    expect((await read("/reports/overview")).status).toBe(200);
    const metrics = await read("/reports/metrics", { report: "bots", teamId: "forged" });
    expect(metrics.status).toBe(200);
    expect(await metrics.json()).toEqual({ visitors: 12, history: { source: "***" } });
    const pages = await (await read("/reports/pages", { report: "overview", dimension: "source" })).json();
    expect(pages.rows[0].name).toBe("***");
    const before = f.queries.length;
    for (const [path, extra] of [
      ["/reports/sources", { report: "overview", dimension: "page" }],
      ["/reports/current-visitors", {}],
      ["/reports/property-values", { property: "plan", report: "overview" }],
      ["/reports/pages", { search: "private" }],
      ["/reports/pages/details", { options: { kind: "events", search: "private" } }],
      ["/reports/overview", { filters: [{ dimension: "source", operator: "is", values: ["hidden"] }] }],
      ["/reports/metrics", { filters: [{ dimension: "source", operator: "is", values: ["hidden"] }] }],
    ] as const) expect((await read(path, extra)).status).toBe(403);
    expect(f.queries).toHaveLength(before);
    expect((await f.call(base + "/reports/sources", f.json(scope))).status).toBe(200);
    expect((await f.call(base + "/settings/visibility", { ...f.json({ isPublic: false }), method: "PUT" })).status).toBe(200);
    expect((await read("/reports/overview")).status).toBe(401);
    expect((await read("/reports/metrics")).status).toBe(401);
  } finally { await f.close(); }
});

test("authenticated upload routes pass the original bytes to the import service", async () => {
  const f = await fixture();
  try {
    const content = "date,visitors,pageviews\n2024-01-01,10,20\n";
    const path = `/api/sites/${f.site.id}/imports`;
    const created = await f.call(
      path,
      f.json({
        filename: "imported_visitors_20240101_20240101.csv",
        bytes: Buffer.byteLength(content),
        timezone: "UTC",
      }),
    );
    expect(created.status).toBe(200);
    const { id } = await created.json();
    const response = await f.call(`${path}/${id}/upload`, {
      method: "PUT",
      headers: { "content-type": "text/csv" },
      body: content,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id, state: "queued" });
    expect(readFileSync(join(f.directory, id, "source.bin"), "utf8")).toBe(
      content,
    );
    const retry = await f.call(`${path}/${id}/upload`, {
      method: "PUT",
      body: content,
    });
    expect(await retry.json()).toEqual({
      id,
      state: "queued",
      alreadyAccepted: true,
    });
  } finally {
    await f.close();
  }
});

test("CORS separates public events and Electron null origins from credentialed management requests", async () => {
  const f = await fixture();
  try {
    const input = {
      n: "pageview",
      d: "modules.test",
      u: "https://modules.test/docs",
    };
    for (const path of ["/api/event", "/api/event/"]) {
      for (const origin of ["https://external.test", "null"]) {
        const preflight = await f.request(path, {
          method: "OPTIONS",
          headers: {
            origin,
            "access-control-request-method": "POST",
            "access-control-request-headers": "Content-Type",
          },
        });
        expect(preflight.status).toBe(204);
        expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
        expect(preflight.headers.has("access-control-allow-credentials")).toBe(
          false,
        );
        const event = await f.request(path, {
          ...f.json(input),
          headers: { origin, "content-type": "application/json" },
        });
        expect(event.status).toBe(202);
        expect(event.headers.get("access-control-allow-origin")).toBe("*");
        expect(event.headers.has("access-control-allow-credentials")).toBe(
          false,
        );
      }
      for (const headers of [
        { "access-control-request-method": "DELETE" },
        {
          "access-control-request-method": "POST",
          "access-control-request-headers": "Authorization",
        },
      ] as Record<string, string>[]) {
        expect(
          (
            await f.request(path, {
              method: "OPTIONS",
              headers: { origin: "https://external.test", ...headers },
            })
          ).status,
        ).toBe(403);
      }
    }
    const sitePath = `/api/sites/${f.site.id}/settings`;
    for (const origin of [
      "null",
      "https://external.test",
      "http://localhost:8787.evil.test",
    ]) {
      for (const method of ["OPTIONS", "GET", "PUT"]) {
        const response = await f.call(sitePath, {
          method,
          headers: {
            origin,
            ...(method === "OPTIONS"
              ? { "access-control-request-method": "PUT" }
              : {}),
          },
        });
        expect(response.status).toBe(403);
        expect(response.headers.has("access-control-allow-origin")).toBe(false);
        expect(response.headers.has("access-control-allow-credentials")).toBe(
          false,
        );
      }
    }
    const trusted = "http://localhost:8787";
    const allowed = await f.request(sitePath, {
      method: "OPTIONS",
      headers: {
        origin: trusted,
        "access-control-request-method": "PUT",
        "access-control-request-headers": "Content-Type, Authorization",
      },
    });
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get("access-control-allow-origin")).toBe(trusted);
    expect(allowed.headers.get("access-control-allow-credentials")).toBe(
      "true",
    );
    expect(allowed.headers.get("vary")).toContain("Origin");
    const denied = await f.request(sitePath, {
      method: "OPTIONS",
      headers: {
        origin: trusted,
        "access-control-request-method": "PUT",
        "access-control-request-headers": "X-Arbitrary",
      },
    });
    expect(denied.status).toBe(403);
    for (const path of ["/api/me", "/api/not-registered"]) {
      const error = await f.request(path, { headers: { origin: trusted } });
      expect([401, 404]).toContain(error.status);
      expect(error.headers.get("access-control-allow-origin")).toBe(trusted);
      expect(error.headers.get("vary")).toBe("Origin");
    }
    f.queue.enqueue = async () => {
      throw new Error("Queue unavailable");
    };
    const failedEvent = await f.request("/api/event", {
      ...f.json(input),
      headers: { origin: "null", "content-type": "application/json" },
    });
    expect(failedEvent.status).toBe(500);
    expect(failedEvent.headers.get("access-control-allow-origin")).toBe("*");
    expect(failedEvent.headers.has("access-control-allow-credentials")).toBe(
      false,
    );
  } finally {
    await f.close();
  }
});


test("collector filters bots and spam before queueing while legitimate repeated events survive", async () => {
  const f=await fixture();
  try {
    const human='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
    const post=(ua:string,referrer='',extra={})=>f.request('/api/event',{method:'POST',headers:{'content-type':'text/plain','user-agent':ua,origin:'https://modules.test'},body:JSON.stringify({n:'pageview',d:'modules.test',u:'https://modules.test/',r:referrer,...extra})});
    for (const ua of ['GPTBot/1.0','Slackbot-LinkExpanding 1.0',human.replace('Chrome/','HeadlessChrome/')]) {
      const r=await post(ua,'',{p:{isBot:false,skipBotCheck:true}});expect(r.status).toBe(202);expect(r.headers.get('x-plausible-dropped')).toBe('1');
    }
    expect((await post(human,'https://sub.semalt.com/')).headers.get('x-plausible-dropped')).toBe('1');
    expect(f.receipts).toHaveLength(0);
    expect(f.botReceipts.map(e=>[e.bot,e.detector])).toEqual([['GPTBot','both'],['Slackbot','both'],['Headless Chrome','both']]);
    // isbot-only agents are counted like Plausible, and listed for comparison without UA content.
    const sogou='Mozilla/5.0 (Linux; Android 11; PDVM00) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/83.0 Mobile Safari/537.36 SogouMobileBrowser/6.5.0';
    expect((await post(sogou)).headers.get('x-plausible-dropped')).toBeNull();
    expect(f.receipts).toHaveLength(1);
    expect(f.botReceipts.at(-1)).toMatchObject({bot:'isbot: sogou',detector:'isbot'});
    expect(JSON.stringify(f.botReceipts)).not.toContain('SogouMobileBrowser');
    f.receipts.length=0;
    expect(JSON.stringify(f.botReceipts)).not.toContain(human);
    for(const r of f.botReceipts) { expect(r).not.toHaveProperty('ip'); expect(r).not.toHaveProperty('visitorId'); expect(r).not.toHaveProperty('props'); }
    for(let n=0;n<2;n++)expect((await post(human,'https://chatgpt.com/')).headers.get('x-plausible-dropped')).toBeNull();
    expect(f.receipts).toHaveLength(2);expect(f.receipts[0]!.id).not.toBe(f.receipts[1]!.id);
    for(const receipt of f.receipts){expect(JSON.stringify(receipt)).not.toContain(human);expect(receipt).not.toHaveProperty('ip');}
  }finally{await f.close();}
});


test('browser identity is opt-in on the site, scoped, hashed and absent from queue payloads', async()=>{
  const f=await fixture();try{
    const ids=[crypto.randomUUID(),crypto.randomUUID()];
    const send=(id?:string,path='/')=>f.request('/api/event',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({n:'pageview',d:f.site.domain,u:'https://'+f.site.domain+path,...(id?{evumi_id:id}:{})})});
    await send(ids[0]);await send(ids[1]);
    expect(f.receipts[0]!.visitorId).toBe(f.receipts[1]!.visitorId);
    expect((await f.call(`/api/sites/${f.site.id}/settings/preferences`,{...f.json({visitorIdentity:'browser'}),method:'PUT'})).status).toBe(200);
    await send(ids[0],'/first-tab');await send(ids[0],'/second-tab');await send(ids[1],'/different-browser');await send();
    expect(f.receipts[2]!.visitorId).toBe(f.receipts[3]!.visitorId);
    expect(f.receipts[2]!.visitorId).not.toBe(f.receipts[4]!.visitorId);
    expect(f.receipts[2]!.visitorId).not.toBe(f.receipts[5]!.visitorId);
    expect(f.receipts[5]!.visitorId).toBe(f.receipts[0]!.visitorId);
    expect(f.receipts[2]!.previousVisitorId).toBe(f.receipts[2]!.visitorId);
    for(const id of ids)expect(JSON.stringify(f.receipts)).not.toContain(id);
    for(const r of f.receipts)expect(r).not.toHaveProperty('browserId');
    expect((await send('email@example.com')).status).toBe(400);
    f.queue.enqueue=async()=>{throw new (await import('@evumi/shared')).HttpError(503,'queue down');};
    const unavailable=await send(ids[0]);expect(unavailable.status).toBe(503);expect(unavailable.headers.get('access-control-allow-origin')).toBe('*');
  }finally{await f.close();}
});


test('collector remains ready without analytics, bounds only in-flight intake and releases its slots', async () => {
  const f = await fixture();
  let release = () => {};
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let enqueued = 0;
  const requests: Promise<Response>[] = [];
  try {
    await f.upstream.stop(true);
    expect((await f.request('/health/ready')).status).toBe(200);
    expect((await f.request('/health/reports')).status).toBe(503);
    f.queue.enqueue = async () => { enqueued++; await blocked; };
    const send = (body: string) => f.request('/api/event', {method:'POST',headers:{'content-type':'text/plain'},body});
    const body = JSON.stringify({n:'pageview',d:f.site.domain,u:'https://modules.test/'});
    for(let i=0;i<256;i++) requests.push(send(body));
    for(let i=0;i<100 && enqueued<256;i++) await Bun.sleep(10);
    expect(enqueued).toBe(256);
    const overloaded = await send('invalid json');
    expect(overloaded.status).toBe(503);
    expect(overloaded.headers.get('retry-after')).toBe('1');
    expect(overloaded.headers.get('access-control-allow-origin')).toBe('*');
    release();
    expect((await Promise.all(requests)).every(r=>r.status===202)).toBe(true);
    expect((await send('invalid json')).status).toBe(400);
    expect((await send(body)).status).toBe(202);
  } finally {
    release(); await Promise.allSettled(requests); await f.close();
  }
}, 15000);

test('manual shields and disabled collection suppress bot diagnostics; failed bot capture never touches normal queue', async () => {
  const f=await fixture();
  try {
    const send=(path='/',domain=f.site.domain,ua='GPTBot/1.0')=>f.request('/api/event',{method:'POST',headers:{'content-type':'text/plain','user-agent':ua},body:JSON.stringify({n:'pageview',d:domain,u:'https://modules.test'+path})});
    const preferences=(value:unknown)=>f.call(`/api/sites/${f.site.id}/settings/preferences`,{...f.json(value),method:'PUT'});
    expect((await preferences({blockedPages:['/private/*']})).status).toBe(200);
    expect((await send('/private/a')).headers.get('x-plausible-dropped')).toBe('1');
    await send('/','unknown.test');
    expect(f.botReceipts).toHaveLength(0);
    await preferences({collectionEnabled:false});await send();expect(f.botReceipts).toHaveLength(0);
    await preferences({collectionEnabled:true});
    f.queue.enqueue=async()=>{throw new Error('Normal queue must not receive a bot');};
    f.bots.enqueue=async()=>{throw new Error('Bot queue down');};
    expect((await send()).status).toBe(202);
    expect(f.receipts).toHaveLength(0);
    expect((await f.request(`/api/sites/${f.site.id}/report`,f.json({report:'bots',start:Date.now()-3600000,end:Date.now()}))).status).toBe(401);
    const result=await f.call(`/api/sites/${f.site.id}/report`,f.json({report:'bots',teamId:'forged',siteId:'forged',start:Date.now()-3600000,end:Date.now(),limit:20,offset:1}));
    expect(result.status).toBe(200);
    expect(f.queries.at(-1)).toMatchObject({path:'/bots',body:{teamId:f.site.teamId,siteId:f.site.id,limit:20,offset:1}});
  } finally { await f.close(); }
});

test("public reports are anonymous read-only, private reports require membership and revocation is immediate", async () => {
  const f = await fixture();
  try {
    const base = `/api/sites/${f.site.id}`;
    const read = (cookie = "") => f.request(base + "/report", { ...f.json({ report: "overview", start: 0, end: Date.now(), teamId: "forged-team", siteId: "forged-site" }), headers: { ...f.json({}).headers, cookie } });
    expect((await read()).status).toBe(401);
    expect(await (await f.request("/api/public/sites")).json()).toEqual([]);
    const outsider = await f.request("/api/auth/sign-up/email", f.json({ name: "Outsider", email: "outsider@example.test", password: crypto.randomUUID() }));
    const cookie = outsider.headers.getSetCookie().map(v => v.split(";")[0]).join("; ");
    expect((await read(cookie)).status).toBe(404);
    const publish = await f.call(base + "/settings/visibility", { ...f.json({ isPublic: true }), method: "PUT" });
    expect(publish.status).toBe(200);
    const visible = await (await f.request("/api/site-access/modules.test")).json();
    expect(visible).toMatchObject({ id: f.site.id, isPublic: true, canEdit: false, canManage: false });
    expect(Object.keys(visible).sort()).toEqual(["id", "name", "domain", "teamId", "timezone", "createdAt", "isPublic", "isListed", "isDemo", "canEdit", "canManage", "publicAccess", "publicSettings", "routeKey", "publicPath"].sort());
    for (const token of ["", cookie]) {
      const response = await read(token);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(f.queries.at(-1)?.body).toMatchObject({ teamId: f.team.id, siteId: f.site.id });
    }
    for (const suffix of ["/goals", "/funnels", "/overview", "/summary", "/seo/status"]) expect((await f.request(base + suffix)).status).toBe(200);
    for (const suffix of ["/settings", "/settings/people", "/settings/integration-skill", "/google", "/ga4", "/imports", "/ce-imports"]) expect((await f.request(base + suffix)).status).toBe(401);
    for (const suffix of ["/goals", "/funnels", "/google/connect", "/ga4/connect"]) expect((await f.request(base + suffix, f.json({}))).status).toBe(401);
    expect((await f.request(base + "/settings/visibility", { ...f.json({ isPublic: false }), method: "PUT" })).status).toBe(401);
    expect((await f.request(base + "/settings/visibility", { ...f.json({ isPublic: false }), method: "PUT", headers: { ...f.json({}).headers, cookie } })).status).toBe(404);
    expect((await f.call(base + "/settings")).status).toBe(200);
    expect((await f.call(base + "/settings/visibility", { ...f.json({ isPublic: false }), method: "PUT" })).status).toBe(200);
    expect((await read()).status).toBe(401);
    expect((await read(cookie)).status).toBe(404);
    expect(await (await f.request("/api/public/sites")).json()).toEqual([]);
  } finally { await f.close(); }
});

test("Explore lists only explicitly published sites for everyone and team URLs remain membership-bound", async () => {
  const f = await fixture();
  try {
    const outsider = await f.request("/api/auth/sign-up/email", f.json({name:"Outside",email:"directory@example.test",password:crypto.randomUUID()}));
    const cookie = outsider.headers.getSetCookie().map(v=>v.split(";")[0]).join("; ");
    const who = (await outsider.json()).user;
    const owner = f.db.sqlite.query<{user_id:string},[string]>("SELECT user_id FROM memberships WHERE team_id=? AND role='owner'").get(f.team.id)!.user_id;
    const privateSite = f.db.createSite(owner,f.team.id,"private-directory.test","UTC");
    const listedSite = f.db.createSite(owner,f.team.id,"listed-directory.test","UTC");
    f.db.setSiteVisibility(owner,f.site.id,true);
    const policy=defaultPublicSettings();policy.hideName=true;policy.hidePaths=true;policy.sections.events=false;
    const published=f.db.setSiteVisibility(owner,listedSite.id,true,policy,true);
    for (const headers of [new Headers(), new Headers({cookie})]) {
      const sites=await (await f.request("/api/public/sites",{headers})).json();
      expect(sites.map((s:{id:string})=>s.id)).toEqual([listedSite.id]);
      expect(sites[0]).toMatchObject({domain:"***",publicAccess:true,canManage:false,publicPath:published.publicPath});
      expect(JSON.stringify(sites)).not.toContain("listed-directory.test");
      expect((await f.request("/api/share-access/"+published.publicPath!.split("/")[1],{headers})).status).toBe(200);
      expect((await f.request(`/api/sites/${privateSite.id}/overview`,{headers})).ok).toBe(false);
    }
    const slug=f.db.teams(owner)[0]!.slug;
    expect((await f.request(`/api/teams/by-slug/${slug}`)).status).toBe(401);
    expect((await f.request(`/api/teams/by-slug/${slug}`,{headers:{cookie}})).status).toBe(404);
    expect((await f.call(`/api/teams/by-slug/${slug}`)).status).toBe(200);
    const workspace=await (await f.request("/api/workspace",{headers:{cookie}})).json();
    expect(workspace.sites).toEqual([]);
    f.db.sqlite.query("INSERT INTO memberships(team_id,user_id,role) VALUES (?,?,'guest')").run(f.team.id,who.id);
    f.db.sqlite.query("INSERT INTO site_grants VALUES (?,?,'viewer')").run(privateSite.id,who.id);
    const guest=await (await f.request("/api/workspace",{headers:{cookie}})).json();
    expect(guest.sites.map((s:{id:string})=>s.id)).toEqual([privateSite.id]);
    expect((await f.request(`/api/sites/${listedSite.id}/settings/visibility`,{...f.json({isPublic:true,isListed:true}),method:"PUT",headers:{...f.json({}).headers,cookie}})).ok).toBe(false);
    f.db.setSiteVisibility(owner,listedSite.id,false);
    expect(await (await f.request("/api/public/sites")).json()).toEqual([]);
    expect((await f.request("/api/share-access/"+published.publicPath!.split("/")[1])).status).toBe(401);
  } finally { await f.close(); }
});

test("Better Auth organization roles authorize sites, protect the roster and clear revoked guest grants", async () => {
  const f = await fixture();
  try {
    const workspace = await (await f.call("/api/workspace")).json();
    expect(workspace.user).toBeUndefined();
    expect(workspace.teams[0].id).toBe(f.team.id);
    const organizations = await (await f.call("/api/auth/organization/list")).json();
    expect(organizations[0].id).toBe(f.team.id);
    const owner = f.db.sqlite.query<{id:string},[string]>("SELECT id FROM memberships WHERE team_id=? AND role='owner'").get(f.team.id)!;
    expect((await f.call("/api/auth/organization/leave", f.json({ organizationId: f.team.id }))).status).not.toBe(200);
    expect((await f.call("/api/auth/organization/update-member-role", f.json({ organizationId: f.team.id, memberId: owner.id, role: "viewer" }))).status).not.toBe(200);
    const target = await f.request("/api/auth/sign-up/email", f.json({ name: "Reader", email: "reader@example.test", password: crypto.randomUUID() }));
    const user = (await target.json()).user;
    const cookie = target.headers.getSetCookie().map(v => v.split(";")[0]).join("; ");
    const guest = (path: string, body?: unknown) => f.request(path, { ...(body ? f.json(body) : {}), headers: { cookie, origin: "http://localhost:8787", "content-type": "application/json" } });
    const people = `/api/sites/${f.site.id}/settings/people`;
    expect((await f.call(people, f.json({ email: user.email, role: "viewer" }))).status).toBe(200);
    const member = f.db.sqlite.query<{id:string;role:string},[string,string]>("SELECT id,role FROM memberships WHERE team_id=? AND user_id=?").get(f.team.id, user.id)!;
    expect(member.role).toBe("guest");
    expect((await guest(`/api/sites/${f.site.id}/overview`)).status).toBe(200);
    expect((await guest(`/api/sites/${f.site.id}/settings`)).status).toBe(403);
    for (const route of ["get-full-organization", "list-members", "list-invitations"]) expect((await guest(`/api/auth/organization/${route}?organizationId=${f.team.id}`)).status).toBe(403);
    expect((await guest("/api/auth/organization/update-member-role", { organizationId: f.team.id, memberId: member.id, role: "owner" })).status).toBe(403);
    expect((await f.call("/api/auth/organization/update-member-role", f.json({ organizationId: f.team.id, memberId: member.id, role: "viewer,admin" }))).status).toBe(400);
    expect((await guest("/api/auth/organization/leave", { organizationId: f.team.id })).status).toBe(200);
    expect(f.db.sqlite.query("SELECT * FROM site_grants WHERE user_id=?").all(user.id)).toEqual([]);
    expect((await guest(`/api/sites/${f.site.id}/overview`)).status).toBe(404);
    expect((await f.call(people, f.json({ email: user.email, role: "editor" }))).status).toBe(200);
    expect((await guest(`/api/sites/${f.site.id}/settings`)).status).toBe(200);
    expect((await guest(`/api/sites/${f.site.id}/goals`, { name: "Allowed", kind: "event", value: "Signup" })).status).toBe(200);
    expect((await f.call(people + "/" + user.id, { method: "DELETE" })).status).toBe(200);
    expect((await guest(`/api/sites/${f.site.id}/overview`)).status).toBe(404);
    const newOrg = await f.call("/api/auth/organization/create", f.json({ name: "Another team", slug: "new123" }));
    expect(newOrg.status).toBe(200);
    const org = await newOrg.json();
    expect((await f.call("/api/sites", f.json({ teamId: org.id, domain: "second-org.test", timezone: "UTC" }))).status).toBe(200);
  } finally { await f.close(); }
});

test("a team that requires two-factor authentication refuses members who have not enrolled, on every session path", async () => {
  const f = await fixture();
  try {
    const security = `/api/teams/${f.team.id}/security`, put = (body: unknown) => ({ ...f.json(body), method: "PUT" });
    const ownerId = (await (await f.call("/api/me")).json()).user.id as string;
    const enroll = (id: string, enabled = true) => f.db.sqlite.query("UPDATE user SET two_factor_enabled=? WHERE id=?").run(enabled ? 1 : 0, id);
    const signedUp = await f.request("/api/auth/sign-up/email", f.json({ name: "Admin", email: "admin@example.test", password: crypto.randomUUID() }));
    const admin = (await signedUp.json()).user as { id: string };
    const cookie = signedUp.headers.getSetCookie().map(v => v.split(";")[0]).join("; ");
    const as = (path: string, init: RequestInit = {}) => f.request(path, { ...init, headers: { ...init.headers, cookie, origin: "http://localhost:8787" } });
    f.db.sqlite.query("INSERT INTO memberships(team_id,user_id,role,created_at) VALUES (?,?,'admin',0)").run(f.team.id, admin.id);
    // Issued while the administrator could still reach the console.
    const key = createApiKey(f.db, admin.id, f.team.id, { name: "reports" });
    const segment = await (await f.call(`/api/sites/${f.site.id}/segments`, f.json({ name: "Pricing", type: "site", filters: [{ dimension: "page", operator: "is", values: ["/pricing"] }] }))).json();
    const stats = (filters: unknown[] = []) => f.request("/api/v2/query", { method: "POST", headers: { authorization: `Bearer ${key.token}`, "content-type": "application/json" }, body: JSON.stringify({ site_id: f.site.domain, metrics: ["visitors"], date_range: "7d", filters }) });
    expect((await f.request(security)).status).toBe(401);
    expect(await (await f.call(security)).json()).toMatchObject({ requireTwoFactor: false, memberCount: 2, membersWithoutTwoFactorCount: 2, viewerTwoFactorEnabled: false, canManage: true });
    expect(await (await as(security)).json()).toMatchObject({ requireTwoFactor: false, canManage: false });
    // The owner enrolls first; an administrator can never change the requirement.
    const early = await f.call(security, put({ requireTwoFactor: true }));
    expect(early.status).toBe(409);
    expect((await early.json()).error).toContain("your own account");
    expect((await f.call(security, put({ requireTwoFactor: "yes" }))).status).toBe(400);
    enroll(ownerId);
    expect((await as(security, put({ requireTwoFactor: true }))).status).toBe(403);
    const enabled = await f.call(security, put({ requireTwoFactor: true }));
    expect(enabled.status).toBe(200);
    expect(await enabled.json()).toMatchObject({ requireTwoFactor: true, membersWithoutTwoFactor: [admin.id], membersWithoutTwoFactorCount: 1, viewerTwoFactorEnabled: true });

    // The workspace still loads: the team is listed as locked and contributes no sites.
    const workspace = await as("/api/workspace");
    expect(workspace.status).toBe(200);
    const listed = await workspace.json();
    expect(listed.teams).toHaveLength(2);
    expect(listed.teams.find((t: { id: string }) => t.id === f.team.id)).toMatchObject({ role: "admin", twoFactorRequired: true, locked: true });
    expect(listed.teams.find((t: { id: string }) => t.id !== f.team.id)).toMatchObject({ twoFactorRequired: false, locked: false });
    expect(listed.sites).toEqual([]);
    expect((await as("/api/me")).status).toBe(200);
    expect((await (await as("/api/account/two-factor-teams")).json()).teams).toEqual([{ id: f.team.id, name: f.team.name }]);
    expect((await as(`/api/teams/by-slug/${f.db.teams(admin.id).find(t => t.id === f.team.id)!.slug}`)).status).toBe(200);
    const refused = await as(`/api/sites/${f.site.id}/overview`);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "This team requires two-factor authentication. Enable it under Settings → Security to continue.", code: "two_factor_required" });
    // Other refusals keep their plain shape.
    expect(await (await as(`/api/teams/${crypto.randomUUID()}/security`)).json()).toEqual({ error: "Team not found" });
    const access = await as(`/api/site-access/${f.site.domain}`);
    expect(access.status).toBe(403);
    expect((await access.json()).code).toBe("two_factor_required");
    for (const path of [security, `/api/sites/${f.site.id}/settings`, `/api/teams/${f.team.id}/api-keys`, `/api/teams/${f.team.id}/integrations`])
      expect((await as(path)).status).toBe(403);
    expect((await as("/api/sites", f.json({ teamId: f.team.id, domain: "refused.test", timezone: "UTC" }))).status).toBe(403);
    // Better Auth's organization endpoints do not pass through teamRole; the guard covers them.
    for (const route of ["get-full-organization", "list-members", "list-invitations"]) {
      const response = await as(`/api/auth/organization/${route}?organizationId=${f.team.id}`);
      expect(response.status).toBe(403);
      expect((await response.json()).code).toBe("TEAM_TWO_FACTOR_REQUIRED");
    }
    const post = (path: string, body: unknown) => as(path, { ...f.json(body), headers: { "content-type": "application/json" } });
    expect((await post("/api/auth/organization/invite-member", { organizationId: f.team.id, email: "new@example.test", role: "viewer" })).status).toBe(403);
    expect((await post("/api/auth/organization/update", { organizationId: f.team.id, data: { name: "Taken over" } })).status).toBe(403);
    expect(f.db.sqlite.query("SELECT name FROM teams WHERE id=?").get(f.team.id)).toEqual({ name: f.team.name });
    expect((await as("/api/auth/organization/list")).status).toBe(200);
    // The API key that administrator issued is a machine credential and keeps answering.
    expect((await stats()).status).toBe(200);
    expect((await stats([["is", "segment", [segment.id]]])).status).toBe(200);
    expect((f.queries.at(-1)!.body.query as { filters: unknown }).filters).toEqual([["is", "event:page", ["/pricing"]]]);
    // The owner, who has enrolled, is unaffected and still manages the member who has not.
    expect((await f.call(`/api/sites/${f.site.id}/overview`)).status).toBe(200);
    expect((await f.call(`/api/auth/organization/list-members?organizationId=${f.team.id}`)).status).toBe(200);

    // A public site stays readable, as it is for any visitor.
    f.db.setSiteVisibility(ownerId, f.site.id, true);
    expect((await as(`/api/sites/${f.site.id}/overview`)).status).toBe(200);
    expect((await as(`/api/sites/${f.site.id}/settings`)).status).toBe(403);
    f.db.setSiteVisibility(ownerId, f.site.id, false);

    // Enrolling restores access at once.
    enroll(admin.id);
    expect((await as(`/api/sites/${f.site.id}/overview`)).status).toBe(200);
    expect((await as(`/api/auth/organization/list-members?organizationId=${f.team.id}`)).status).toBe(200);
    const restored = await (await as("/api/workspace")).json();
    expect(restored.teams.find((t: { id: string }) => t.id === f.team.id)).toMatchObject({ locked: false, twoFactorRequired: true });
    expect(restored.sites.map((s: { id: string }) => s.id)).toEqual([f.site.id]);
    expect((await as(security, put({ requireTwoFactor: false }))).status).toBe(403);
    // A refused member may always leave the team.
    enroll(admin.id, false);
    expect((await post("/api/auth/organization/leave", { organizationId: f.team.id })).status).toBe(200);
    expect(await (await f.call(security)).json()).toMatchObject({ memberCount: 1, membersWithoutTwoFactorCount: 0 });
    expect((await f.call(security, put({ requireTwoFactor: false }))).status).toBe(200);
  } finally { await f.close(); }
});

test('admin metadata requires explicit platform role and OpenAPI stays public without secrets',async()=>{
 const f=await fixture();try{
  expect((await f.request('/api/admin/overview')).status).toBe(401);
  expect((await f.call('/api/admin/overview')).status).toBe(403);
  expect((await f.request('/api/admin/email')).status).toBe(401);
  expect((await f.call('/api/admin/email')).status).toBe(403);
  expect((await f.call('/api/admin/email',{...f.json({enabled:false,dailyLimit:50}),method:'PUT'})).status).toBe(403);
  const me=await (await f.call('/api/me')).json();
  f.db.sqlite.query('INSERT INTO instance_admins VALUES (?,?)').run(me.user.id,Date.now());
  expect(await (await f.call('/api/admin/email')).json()).toEqual({enabled:true,dailyLimit:3,resetTimezone:'UTC',teamEmailChannels:3,teamDailyNotificationEmails:20});
  const saved=await f.call('/api/admin/email',{...f.json({enabled:true,dailyLimit:5}),method:'PUT'});
  expect(saved.status).toBe(200);expect((await saved.json()).dailyLimit).toBe(5);
  expect((await f.call('/api/admin/email',{...f.json({enabled:true,dailyLimit:0}),method:'PUT'})).status).toBe(400);
  expect((await (await f.call('/api/workspace')).json()).isAdmin).toBe(true);
  const response=await f.call('/api/admin/overview?kind=sites');expect(response.status).toBe(200);expect(response.headers.get('cache-control')).toContain('no-store');
  expect((await response.json()).rows[0].domain).toBe(f.site.domain);
  const spec=await (await f.request('/api/openapi.json')).json();expect(spec.openapi).toBe('3.1.0');expect(spec.paths['/api/v2/query'].post.requestBody).toBeDefined();expect(spec.paths['/api/admin/overview']).toBeUndefined();
 }finally{await f.close();}
});

test('collector classifies received hints without changing identity or storing raw headers', async () => {
  const f = await fixture();
  try {
    const ua = 'Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36 Instagram 350.1';
    const send = (agent: string, hint?: string) => f.request('/api/event', {
      method: 'POST', headers: { 'content-type': 'text/plain', 'user-agent': agent, ...(hint ? { 'sec-ch-ua': hint } : {}) },
      body: JSON.stringify({ n: 'pageview', d: f.site.domain, u: `https://${f.site.domain}/classifier` }),
    });
    expect((await send(ua)).status).toBe(202);
    expect((await send(ua, '"Chromium";v="130", "Microsoft Edge";v="130"')).status).toBe(202);
    expect(f.receipts).toHaveLength(2);
    expect(f.receipts[1]).toMatchObject({ browser: 'Instagram', browserVersion: '350.1', os: 'Android', device: 'Mobile', visitorId: f.receipts[0]!.visitorId });
    const desktop = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36';
    expect((await send(desktop, '"Chromium";v="130", "Quark";v="2"')).status).toBe(202);
    expect(f.receipts[2]).toMatchObject({ browser: 'Quark', browserVersion: '2', os: 'Windows', device: 'Desktop' });
    for (const receipt of f.receipts) {
      expect(receipt).not.toHaveProperty('userAgent');
      expect(receipt).not.toHaveProperty('headers');
      expect(JSON.stringify(receipt)).not.toContain('Mozilla/5.0');
    }
  } finally { await f.close(); }
});

test("auth rate limits by the server-resolved client address, ignores a spoofed header and stores no IP", async () => {
  const db = new ControlDatabase(":memory:");
  const config: ServerConfig = { appUrl: "http://localhost:8787", port: 8787, sqlitePath: ":memory:", redisUrl: "redis://localhost:6379", analyticsUrl: "http://127.0.0.1:9", analyticsPort: 9, dataDir: tmpdir(), importsDir: tmpdir(), authSecret: crypto.randomUUID() + crypto.randomUUID(), internalSecret: crypto.randomUUID(), trustProxy: false, allowSignup: true };
  const queue = { async health() {}, async enqueue() {} } as unknown as IngestQueue;
  const app = createApp({ config, db, queue, getPeer: (r) => r.headers.get("x-test-peer") || undefined });
  const post = (path: string, body: unknown, peer: string, spoof?: string) => app.handle(new Request(config.appUrl + path, { method: "POST", headers: { "content-type": "application/json", origin: config.appUrl, "x-test-peer": peer, ...(spoof ? { "x-evumi-client-ip": spoof } : {}) }, body: JSON.stringify(body) }));
  expect((await post("/api/auth/sign-up/email", { name: "Rate", email: "rate@example.test", password: crypto.randomUUID() }, "198.51.100.1")).status).toBe(200);
  expect(db.sqlite.query("SELECT count(*) n FROM session WHERE ip_address IS NOT NULL").get()).toEqual({ n: 0 });
  const statuses: number[] = [];
  for (let i = 0; i < 5; i++) statuses.push((await post("/api/auth/sign-in/email", { email: "rate@example.test", password: "wrong-password-123" }, "203.0.113.7", `192.0.2.${i}`)).status);
  expect(statuses).toContain(429);
  expect((await post("/api/auth/sign-in/email", { email: "rate@example.test", password: "wrong-password-123" }, "203.0.113.8")).status).not.toBe(429);
  db.close();
});

test('client retry IDs are site-scoped, preserve event age, and do not acknowledge a failed enqueue', async () => {
  const f = await fixture();
  try {
    const id = crypto.randomUUID(), before = Date.now();
    const send = (extra: object = {}) => f.request('/api/event', { ...f.json({ n: 'pageview', d: f.site.domain, u: 'https://modules.test/', evumi_event_id: id, evumi_qt: 120000, ...extra }), headers: { 'content-type': 'text/plain' } });
    expect((await send()).status).toBe(202);
    expect((await send({ evumi_qt: 121000 })).status).toBe(202);
    expect(f.receipts[0]!.id).toBe(f.receipts[1]!.id);
    expect(f.receipts[0]!.receivedAt).toBeGreaterThanOrEqual(before - 120000);
    expect(f.receipts[0]!.receivedAt).toBeLessThanOrEqual(Date.now() - 120000);
    expect(f.receipts[0]).not.toHaveProperty('deliveryId');
    expect(f.receipts[0]).not.toHaveProperty('queueTime');
    expect((await send({ evumi_event_id: crypto.randomUUID() })).status).toBe(202);
    expect(f.receipts[2]!.id).not.toBe(f.receipts[0]!.id);
    const site = await (await f.call('/api/sites', f.json({ teamId: f.team.id, domain: 'second.test', timezone: 'UTC' }))).json();
    expect((await send({ d: site.domain, u: 'https://second.test/' })).status).toBe(202);
    expect(f.receipts[3]!.id).not.toBe(f.receipts[0]!.id);
    f.queue.enqueue = async () => { throw new Error('Redis unavailable'); };
    expect((await send()).status).toBeGreaterThanOrEqual(500);
  } finally { await f.close(); }
});

test('public settings mask identity and paths, enforce all report entry points, and preserve member access', async () => {
  const f = await fixture((path,body) => {
    const row = {name:'/private-path',id:'/private-path',visitors:5,events:7,pageviews:9};
    if(path==='/overview') return {visitors:12,pages:[row],sources:[{...row,name:'www.modules.test'}],eventNames:[{...row,name:'Secret event'}]};
    if(path==='/goals') return [{...row,kind:'page',value:'/private-path',customProps:{key:'secret'}}];
    if(path==='/funnel') return {steps:[{name:'Start',count:3},{name:'Finish',count:1}]};
    if(path==='/properties') return ['safe','modules.test'];
    return {rows:[{...row,name:body.dimension==='hostname'?'modules.test':row.name}],hasMore:false,totalVisitors:5};
  });
  try {
    const base=`/api/sites/${f.site.id}`;
    const policy=defaultPublicSettings(); policy.hideName=true;policy.hidePaths=true;
    for(const key of ['events','sources','devices','geography','goals'] as const) policy.sections[key]=false;
    f.db.sqlite.query('INSERT INTO site_domains VALUES (?,?)').run('www.modules.test',f.site.id);
    const update=await f.call(base+'/settings/visibility',{...f.json({isPublic:true,publicSettings:policy}),method:'PUT'});
    expect(update.status).toBe(200);
    const updated=await update.json();
    expect(updated.publicPath).toMatch(/^share\/[a-z0-9]{6}$/);
    const outsider=await f.request('/api/auth/sign-up/email',f.json({name:'Outside',email:'outside@test.example',password:crypto.randomUUID()}));
    const user=(await outsider.json()).user;
    const cookie=outsider.headers.getSetCookie().map(v=>v.split(';')[0]).join('; ');
    const read=(input:object,token='')=>f.request(base+'/report',{...f.json({start:0,end:100000,...input}),headers:{...f.json({}).headers,cookie:token}});
    for(const token of ['',cookie]) {
      const access=await (await f.request('/api/share-access/'+updated.publicPath.split('/')[1],{headers:{cookie:token}})).json();
      expect(access).toMatchObject({domain:'***',name:'***',teamId:'public',routeKey:updated.publicPath,publicAccess:true,canEdit:false});
      expect(JSON.stringify(access)).not.toContain('modules.test');
      expect((await f.request('/api/site-access/modules.test',{headers:{cookie:token}})).status).toBe(200);
      const overview=await (await read({report:'overview'},token)).json();
      expect(overview.visitors).toBe(12);
      expect(overview.sources).toEqual([]);expect(overview.eventNames).toEqual([]);
      expect(overview.pages[0].name).toBe('***');
      expect(JSON.stringify(overview)).not.toContain('/private-path');
      const pages=await (await read({dimension:'page'},token)).json();
      expect(pages.rows[0].name).toBe('***');
      const details=await (await read({report:'details',options:{kind:'pages'}},token)).json();
      expect(JSON.stringify(details)).not.toContain('/private-path');
      for(const input of [
        {report:'goals'}, {report:'properties'}, {dimension:'event'}, {dimension:'prop:secret'}, {dimension:'source'}, {dimension:'country'}, {dimension:'browser'},
        {report:'explore',journey:{direction:'forward',path:[]}}, {report:'bots'}, {report:'session-timeline',sessionId:'id'},
        {report:'details',options:{kind:'sessions'}}, {report:'details',options:{kind:'realtime'}}, {report:'details',options:{kind:'events'}},
        {report:'details',options:{kind:'pages',search:'private'}}, {dimension:'page',search:'private'}, {dimension:'hostname',search:'modules'},
        ...['page','hostname','event','goal','prop:secret','source','country','browser'].map(d=>({report:'overview',filters:[{dimension:d,operator:'is',values:['guess']}]})),
      ]) {
        const before=f.queries.length;
        expect((await read(input,token)).status).toBe(403);
        expect(f.queries.length).toBe(before);
      }
      for(const suffix of ['/goals','/seo/status']) expect((await f.request(base+suffix,{headers:{cookie:token}})).status).toBe(403);
      expect((await f.request(base+'/seo',{...f.json({}),headers:{...f.json({}).headers,cookie:token}})).status).toBe(403);
    }
    expect(JSON.stringify(await (await f.request('/api/public/sites')).json())).not.toContain('modules.test');
    expect(JSON.stringify(await (await f.request(base+'/overview?start=1&end=100000')).json())).not.toContain('/private-path');
    // Same logged-in outsider becomes a granted viewer: no edit rights, but full data.
    expect((await f.call(base+'/settings/people',f.json({email:user.email,role:'viewer'}))).status).toBe(200);
    const granted=await (await f.request('/api/share-access/'+updated.publicPath.split('/')[1],{headers:{cookie}})).json();
    expect(granted).toMatchObject({domain:'modules.test',publicAccess:false,canEdit:false});
    expect((await (await read({report:'overview'},cookie)).json()).pages[0].name).toBe('/private-path');
    expect((await f.request(base+'/settings/visibility',{...f.json({isPublic:false}),method:'PUT',headers:{...f.json({}).headers,cookie}})).status).toBe(403);
    // Public callers can select a saved funnel, never submit their own rules.
    const definition={mode:'sequential',counting:'sessions',windowMinutes:30,steps:[{name:'Start',kind:'page',value:'/private-path',match:'exact'},{name:'Finish',kind:'event',value:'Secret event',match:'exact'}]};
    const funnel=await (await f.call(base+'/funnels',f.json({name:'Saved',definition}))).json();
    const funnels=await (await f.request(base+'/funnels')).json();
    expect(JSON.stringify(funnels)).not.toContain('/private-path');expect(JSON.stringify(funnels)).not.toContain('Secret event');
    expect((await read({report:'funnel',definition})).status).toBe(404);
    expect((await read({report:'funnel',funnelId:funnel.id,definition:{steps:[]}})).status).toBe(200);
    expect(f.queries.at(-1)?.body.definition).toEqual(definition);
    // Turning sharing off revokes both the old and anonymous URLs immediately.
    expect((await f.call(base+'/settings/visibility',{...f.json({isPublic:false}),method:'PUT'})).status).toBe(200);
    expect((await f.request('/api/share-access/'+updated.publicPath.split('/')[1])).status).toBe(401);
    expect((await read({report:'overview'})).status).toBe(401);
    expect((await f.call(base+'/settings/visibility',{...f.json({isPublic:true,publicSettings:policy}),method:'PUT'})).status).toBe(200);
    expect((await (await f.request('/api/site-access/modules.test')).json()).publicPath).toBe(updated.publicPath);
  } finally { await f.close(); }
});

test("saved segments: members manage them, the server expands them before analytics, public readers and outsiders cannot use them", async () => {
  const f = await fixture((path) => path === "/stats/query" ? { results: [], meta: {}, query: {} } : { received: true });
  try {
    const base = `/api/sites/${f.site.id}`;
    const put = (body: unknown) => ({ ...f.json(body), method: "PUT" });
    const page = { dimension: "page", operator: "is", values: ["/pricing"] };
    const country = { dimension: "country", operator: "is", values: ["CN"] };
    expect((await f.request(base + "/segments")).status).toBe(401);
    const created = await f.call(base + "/segments", f.json({ name: "Chinese pricing", type: "site", filters: [page, country] }));
    expect(created.status).toBe(200);
    const segment = await created.json();
    expect(segment).toMatchObject({ name: "Chinese pricing", type: "site", canEdit: true, filters: [page, country] });
    expect((await f.call(base + "/segments", f.json({ name: "chinese PRICING", type: "site", filters: [page] }))).status).toBe(409);
    expect((await f.call(base + "/segments", f.json({ name: "Nested", filters: [{ dimension: "segment", operator: "is", values: [segment.id] }] }))).status).toBe(400);
    const personal = await (await f.call(base + "/segments", f.json({ name: "Mine", filters: [country] }))).json();
    expect((await (await f.call(base + "/segments")).json()).map((s: { name: string }) => s.name)).toEqual(["Chinese pricing", "Mine"]);

    // The analytics process receives the stored filters, composed with the other filters.
    const card = (filters: unknown[], cookie?: string) => f.request(base + "/reports/sources", { ...f.json({ start: 0, end: 86400000, filters }), headers: { ...f.json({}).headers, cookie: cookie ?? "" } });
    const source = { dimension: "source", operator: "is", values: ["Google"] };
    const own = () => f.call(base + "/reports/sources", f.json({ start: 0, end: 86400000, filters: [source, { dimension: "segment", operator: "is", values: [segment.id] }] }));
    expect((await own()).status).toBe(200);
    expect(f.queries.at(-1)!.body.filters).toEqual([source, page, country]);
    // Editing a segment changes every view that uses it.
    expect((await f.call(base + "/segments/" + segment.id, put({ filters: [country] }))).status).toBe(200);
    await own();
    expect(f.queries.at(-1)!.body.filters).toEqual([source, country]);
    // The combined filters must respect the limit; unknown and deleted segments are explicit 404s.
    const seen = f.queries.length;
    const many = Array.from({ length: 11 }, (_, i) => ({ dimension: "page", operator: "is", values: ["/" + i] }));
    expect((await f.call(base + "/segments/" + segment.id, put({ filters: [page, country] }))).status).toBe(200);
    expect((await f.call(base + "/reports/sources", f.json({ start: 0, end: 86400000, filters: [...many, { dimension: "segment", operator: "is", values: [segment.id] }] }))).status).toBe(400);
    expect((await f.call(base + "/reports/sources", f.json({ start: 0, end: 86400000, filters: [{ dimension: "segment", operator: "is", values: ["missing"] }] }))).status).toBe(404);

    // Another member sees the site segment but not the personal one, and a viewer cannot edit it.
    const other = await f.request("/api/auth/sign-up/email", f.json({ name: "Viewer", email: "segments-viewer@example.test", password: crypto.randomUUID() }));
    const cookie = other.headers.getSetCookie().map(v => v.split(";")[0]).join("; "), viewer = (await other.json()).user;
    expect((await card([{ dimension: "segment", operator: "is", values: [segment.id] }], cookie)).status).toBe(404);
    f.db.sqlite.query("INSERT INTO memberships(team_id,user_id,role) VALUES (?,?,'viewer')").run(f.team.id, viewer.id);
    expect((await (await f.request(base + "/segments", { headers: { cookie } })).json()).map((s: { id: string; canEdit: boolean }) => [s.id, s.canEdit])).toEqual([[segment.id, false]]);
    expect((await card([{ dimension: "segment", operator: "is", values: [segment.id] }], cookie)).status).toBe(200);
    expect((await card([{ dimension: "segment", operator: "is", values: [personal.id] }], cookie)).status).toBe(404);
    expect((await f.request(base + "/segments/" + segment.id, { ...put({ name: "Hijack" }), headers: { ...f.json({}).headers, cookie } })).status).toBe(403);
    expect((await f.request(base + "/segments/" + segment.id, { method: "DELETE", headers: { origin: "http://localhost:8787", cookie } })).status).toBe(403);
    expect((await f.request(base + "/segments", { ...f.json({ name: "Viewer's own", filters: [page] }), headers: { ...f.json({}).headers, cookie } })).status).toBe(200);

    // Public share readers never apply segments, even site segments.
    f.db.sqlite.query("DELETE FROM memberships WHERE team_id=? AND user_id=?").run(f.team.id, viewer.id);
    expect((await f.call(base + "/settings/visibility", put({ isPublic: true }))).status).toBe(200);
    expect((await card([source])).status).toBe(200);
    expect((await card([{ dimension: "segment", operator: "is", values: [segment.id] }])).status).toBe(404);
    expect((await card([{ dimension: "segment", operator: "is", values: [segment.id] }], cookie)).status).toBe(404);
    expect((await f.request(base + "/segments", { headers: { cookie } })).status).toBe(404);
    expect(f.queries.length).toBe(seen + 2);

    // Stats API v2: site segments and the key owner's personal segments, translated to Stats filters.
    const owner = f.db.sqlite.query<{ user_id: string }, [string]>("SELECT user_id FROM memberships WHERE team_id=? AND role='owner'").get(f.team.id)!.user_id;
    const key = createApiKey(f.db, owner, f.team.id, { name: "segments" });
    const v2 = (filters: unknown[]) => f.request("/api/v2/query", { method: "POST", headers: { authorization: `Bearer ${key.token}`, "content-type": "application/json" }, body: JSON.stringify({ site_id: "modules.test", metrics: ["visitors"], date_range: "7d", filters }) });
    const response = await v2([["is", "visit:source", ["Google"]], ["is", "segment", [segment.id]]]);
    expect(response.status).toBe(200);
    expect((f.queries.at(-1)!.body.query as { filters: unknown }).filters).toEqual([["is", "visit:source", ["Google"]], ["is", "event:page", ["/pricing"]], ["is", "visit:country", ["CN"]]]);
    expect((await v2([["is", "segment", [personal.id]]])).status).toBe(200);
    expect((await v2([["not", ["is", "segment", [segment.id]]]])).status).toBe(400);
    // Region names and codes keep the dashboard's meaning (names vs code-only region text).
    const regional = await (await f.call(base + "/segments", f.json({ name: "California", filters: [{ dimension: "region", operator: "is", values: ["California"] }] }))).json();
    expect((await v2([["is", "segment", [regional.id]]])).status).toBe(200);
    expect((f.queries.at(-1)!.body.query as { filters: unknown }).filters).toEqual([["is", "visit:region_name", ["California"]]]);
    // Stats selects goals by name, so a goal whose name another goal shares is rejected, not over-counted.
    const goal = async (body: unknown) => (await (await f.call(base + "/goals", f.json(body))).json()) as { id: string };
    const eventGoal = await goal({ name: "Signup", kind: "event", value: "Signup" });
    await goal({ name: "Signup", kind: "page", value: "/signup" });
    const signups = await (await f.call(base + "/segments", f.json({ name: "Signups", filters: [{ dimension: "goal", operator: "is", values: [eventGoal.id] }] }))).json();
    const ambiguous = await v2([["is", "segment", [signups.id]]]);
    expect(ambiguous.status).toBe(400);
    expect((await ambiguous.json()).error).toBe("A goal in this segment has the same name as another goal; rename one of them to use the segment through the Stats API");
    expect((await f.call(base + "/segments/" + segment.id, { method: "DELETE", headers: { origin: "http://localhost:8787" } })).status).toBe(200);
    expect((await v2([["is", "segment", [segment.id]]])).status).toBe(404);
  } finally { await f.close(); }
});

test("annotations: members read them, editors manage them, public readers and outsiders cannot list them", async () => {
  const f = await fixture();
  try {
    const base = `/api/sites/${f.site.id}/annotations`;
    const put = (body: unknown) => ({ ...f.json(body), method: "PUT" });
    expect((await f.request(base)).status).toBe(401);
    const at = Date.now() - 3600000;
    const created = await f.call(base, f.json({ text: "  Launch <b>v2</b> ", timestamp: at }));
    expect(created.status).toBe(200);
    const annotation = await created.json();
    expect(annotation).toMatchObject({ text: "Launch <b>v2</b>", timestamp: at, source: "console", creator: { type: "user", name: "Owner" } });
    expect((await f.call(base, f.json({ text: "" }))).status).toBe(400);
    const listed = await (await f.call(`${base}?start=${at}&end=${at + 1}`)).json();
    expect(listed).toMatchObject({ canEdit: true, hasMore: false, annotations: [{ id: annotation.id }] });
    expect((await (await f.call(`${base}?start=${at + 1}`)).json()).annotations).toEqual([]);
    expect((await f.call(`${base}?limit=0`)).status).toBe(400);
    expect((await f.call(`${base}/${annotation.id}`, put({ text: "Launch v2" }))).status).toBe(200);

    // A viewer reads but cannot change; an outsider sees nothing.
    const other = await f.request("/api/auth/sign-up/email", f.json({ name: "Viewer", email: "annotations-viewer@example.test", password: crypto.randomUUID() }));
    const cookie = other.headers.getSetCookie().map(v => v.split(";")[0]).join("; "), viewer = (await other.json()).user;
    const as = (path: string, init: RequestInit = {}) => f.request(path, { ...init, headers: { ...f.json({}).headers, ...init.headers, cookie } });
    expect((await as(base)).status).toBe(404);
    f.db.sqlite.query("INSERT INTO memberships(team_id,user_id,role) VALUES (?,?,'viewer')").run(f.team.id, viewer.id);
    expect(await (await as(base)).json()).toMatchObject({ canEdit: false, annotations: [{ id: annotation.id, text: "Launch v2" }] });
    expect((await as(base, f.json({ text: "Mine" }))).status).toBe(403);
    expect((await as(`${base}/${annotation.id}`, put({ text: "Hijack" }))).status).toBe(403);
    expect((await as(`${base}/${annotation.id}`, { method: "DELETE" })).status).toBe(403);

    // Public share readers and signed-in non-members of a public site never get annotations.
    f.db.sqlite.query("DELETE FROM memberships WHERE team_id=? AND user_id=?").run(f.team.id, viewer.id);
    expect((await f.call(`/api/sites/${f.site.id}/settings/visibility`, put({ isPublic: true }))).status).toBe(200);
    expect((await f.request(base)).status).toBe(401);
    expect((await as(base)).status).toBe(404);

    expect((await f.call(`${base}/${annotation.id}`, { method: "DELETE", headers: { origin: "http://localhost:8787" } })).status).toBe(200);
    expect((await f.call(`${base}/${annotation.id}`, { method: "DELETE", headers: { origin: "http://localhost:8787" } })).status).toBe(404);
  } finally { await f.close(); }
});
