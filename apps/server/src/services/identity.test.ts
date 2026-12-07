import { test, expect } from "bun:test";
import {
  canonicalAddress,
  dimensions,
  visitorId,
  browserVisitorId,
  safeReferrer,
  peerAddress,
  clientAddress,
  resolveClient,
  rootDomain,
} from "./identity";
import { parseEvent } from "@evumi/plausible-compat";
import { parseTrustedProxies, trustedProxiesFromEnv, cloudflareRanges } from "./trusted-proxies";
import { ControlDatabase } from "@evumi/db";

test("cookieless identity separates IP, UA and site; daily rotation retains only the midnight bridge", () => {
  const db = new ControlDatabase(":memory:");
  try {
    const t = Date.UTC(2026, 9, 15),
      [today, yesterday] = db.salts(t);
    const id = visitorId(today, "site-a", "192.0.2.1", "browser");
    expect(visitorId(today, "site-a", "192.0.2.1", "browser")).toBe(id);
    for (const args of [
      [today, "site-b", "192.0.2.1", "browser"],
      [today, "site-a", "192.0.2.2", "browser"],
      [today, "site-a", "192.0.2.1", "other"],
      [yesterday, "site-a", "192.0.2.1", "browser"],
    ])
      expect(visitorId(...(args as [string, string, string, string]))).not.toBe(
        id,
      );
    const next = db.salts(t + 86400000);
    expect(next[1]).toBe(today);
    db.salts(t + 2 * 86400000);
    expect(
      db.sqlite.query("SELECT day FROM daily_salts ORDER BY day").all(),
    ).toEqual([
      { day: "2026-10-15" },
      { day: "2026-10-16" },
      { day: "2026-10-17" },
    ]);
    db.salts(t + 3 * 86400000);
    expect(
      db.sqlite.query("SELECT day FROM daily_salts ORDER BY day").all(),
    ).toEqual([
      { day: "2026-10-16" },
      { day: "2026-10-17" },
      { day: "2026-10-18" },
    ]);
  } finally {
    db.close();
  }
});
test("stable browser identifiers are isolated by site, host partition and server secret", () => {
  const id = crypto.randomUUID(),
    a = browserVisitorId("secret", "site-a", "", id);
  expect(browserVisitorId("secret", "site-a", "", id)).toBe(a);
  expect(browserVisitorId("secret", "site-b", "", id)).not.toBe(a);
  expect(browserVisitorId("secret", "site-a", "second.test", id)).not.toBe(a);
  expect(browserVisitorId("other", "site-a", "", id)).not.toBe(a);
  expect(a).not.toContain(id);
});
test("referrers lose credentials, query and fragments before queueing, forwarded IP is trusted only by configuration", () => {
  expect(
    safeReferrer(
      "https://user:secret@search.test/path?q=email#token",
      "site.test",
    ),
  ).toBe("https://search.test/path");
  expect(safeReferrer("https://www.site.test/path?q=x", "site.test")).toBe("");
  expect(safeReferrer("file:///Users/private/index.html", "site.test")).toBe(
    "",
  );
  const request = new Request("https://collector.test/api/event", {
    headers: { "x-forwarded-for": "192.0.2.5, 198.51.100.9" },
  });
  expect(peerAddress(request, "127.0.0.1", false)).toBe("127.0.0.1");
  expect(peerAddress(request, "127.0.0.1", true)).toBe("198.51.100.9");
});

test('collection reads the visitor address in Plausible RemoteIP order without TRUST_PROXY',()=>{
  const at=(headers:Record<string,string>)=>clientAddress(new Request('https://collector.test/api/event',{headers}),'10.0.0.1');
  expect(at({})).toBe('10.0.0.1');
  expect(at({'x-forwarded-for':'192.0.2.5, 198.51.100.9'})).toBe('192.0.2.5');
  expect(at({'x-forwarded-for':'192.0.2.5:4711'})).toBe('192.0.2.5');
  expect(at({'forwarded':'for="[2001:db8::1]:4711";proto=https'})).toBe('2001:db8::1');
  expect(at({'b-forwarded-for':'203.0.113.4','x-forwarded-for':'192.0.2.5'})).toBe('203.0.113.4');
  expect(at({'cf-connecting-ip':'2001:db8::2','x-forwarded-for':'192.0.2.5'})).toBe('2001:db8::2');
  expect(at({'x-plausible-ip':'198.51.100.7','cf-connecting-ip':'2001:db8::2'})).toBe('198.51.100.7');
  expect(at({'x-forwarded-for':'::ffff:192.0.2.9'})).toBe('192.0.2.9');
  expect(at({'x-forwarded-for':'not-an-ip'})).toBe('10.0.0.1');
  // Berth's edge-resolved address leads only when GEO_HEADERS names berth.
  const berth={'x-berth-client-ip':'203.0.113.8','cf-connecting-ip':'2001:db8::2'};
  expect(at(berth)).toBe('2001:db8::2');
  expect(clientAddress(new Request('https://collector.test/api/event',{headers:berth}),'10.0.0.1',true)).toBe('203.0.113.8');
  expect(clientAddress(new Request('https://collector.test/api/event',{headers:{'x-berth-client-ip':'bad','x-forwarded-for':'192.0.2.5'}}),'10.0.0.1',true)).toBe('192.0.2.5');
});

test('TRUSTED_PROXIES parses addresses, CIDR ranges and keywords, and rejects anything else at startup', () => {
  expect(parseTrustedProxies('')).toBeNull();
  expect(parseTrustedProxies(' , ')).toBeNull();
  const trusted = parseTrustedProxies('loopback, Private,cloudflare,203.0.113.7, 2001:db8:a::/48, ::ffff:198.51.100.0/120, loopback')!;
  expect(trusted.keywords).toEqual(['loopback', 'private', 'cloudflare']);
  expect(trusted.customRanges).toBe(3);
  for (const ip of ['127.0.0.1', '127.8.9.10', '::1', '::ffff:127.0.0.1', '10.1.2.3', '172.31.255.255', '192.168.0.1',
    '100.64.0.1', '100.127.255.255', 'fd12:3456::1', 'fc00::1', '173.245.48.1', '104.16.0.1', '2606:4700:10::6816:1',
    '2a06:98c7:ffff::1', '203.0.113.7', '::ffff:203.0.113.7', '2001:db8:a:ffff::1', '198.51.100.255'])
    expect([ip, trusted.has(ip)]).toEqual([ip, true]);
  for (const ip of ['203.0.113.8', '172.32.0.1', '100.128.0.1', '169.254.169.254', 'fe80::1', '2001:db8:b::1', '198.51.101.0',
    '8.8.8.8', '2a06:98c8::1', 'unknown', '', undefined])
    expect([ip, trusted.has(ip)]).toEqual([ip, false]);
  // Every bundled Cloudflare range parses, in both families.
  expect(parseTrustedProxies('cloudflare')!.has('2c0f:f248::1')).toBe(true);
  expect(cloudflareRanges.some(range => range.includes(':'))).toBe(true);
  // A host address with set bits names its network; a single address matches only itself.
  expect(parseTrustedProxies('10.1.2.3/8')!.has('10.200.0.1')).toBe(true);
  expect(parseTrustedProxies('2001:db8::5')!.has('2001:db8::6')).toBe(false);
  expect(parseTrustedProxies('0.0.0.0/0')!.has('::1')).toBe(false);
  for (const entry of ['localhost', '10.0.0.0/33', '2001:db8::/129', '10.0.0.0/', '10.0.0.0/8/1', '10.0.0', '::ffff:10.0.0.0/95', '10.0.0.0/-1', 'cloudflare-ipv4'])
    expect(() => parseTrustedProxies(`loopback,${entry}`)).toThrow(`TRUSTED_PROXIES: invalid entry "${entry}"`);
  expect(() => trustedProxiesFromEnv('private,bogus')).toThrow('TRUSTED_PROXIES');
  expect(trustedProxiesFromEnv('')).toBeNull();
});

test('with TRUSTED_PROXIES, forwarding headers count only from a trusted peer and the chain is walked from the right', () => {
  const trusted = parseTrustedProxies('loopback,private')!;
  const at = (headers: Record<string, string>, peer = '127.0.0.1', berth = false) =>
    clientAddress(new Request('https://collector.test/api/event', { headers }), peer, berth, trusted);
  // An untrusted peer's headers are ignored, whatever they claim.
  const spoofed = { 'x-forwarded-for': '198.51.100.1', 'x-plausible-ip': '198.51.100.2', 'cf-connecting-ip': '198.51.100.3',
    'b-forwarded-for': '198.51.100.4', forwarded: 'for=198.51.100.5', 'x-berth-client-ip': '198.51.100.6' };
  expect(at(spoofed, '203.0.113.9', true)).toBe('203.0.113.9');
  expect(at(spoofed, '::ffff:203.0.113.9')).toBe('203.0.113.9');
  expect(at({ 'x-forwarded-for': '203.0.113.5' }, '')).toBe('unknown');
  // A trusted peer: the first untrusted hop from the right; a client-supplied left part is ignored.
  expect(at({ 'x-forwarded-for': '198.51.100.1, 203.0.113.5, 10.0.0.2' })).toBe('203.0.113.5');
  expect(at({ 'x-forwarded-for': '198.51.100.1, 203.0.113.5:4711, 10.0.0.2:80' })).toBe('203.0.113.5');
  expect(at({ 'x-forwarded-for': '2001:db8::7, [::ffff:10.0.0.3]:443' })).toBe('2001:db8::7');
  expect(at({ 'x-forwarded-for': '::ffff:203.0.113.5' }, '::ffff:127.0.0.1')).toBe('203.0.113.5');
  expect(at({ 'x-forwarded-for': '203.0.113.5' }, '::1')).toBe('203.0.113.5');
  // Forwarded `for=` the same way, when X-Forwarded-For names no untrusted hop.
  expect(at({ forwarded: 'for=198.51.100.1, for="[2001:db8::9]:4711";proto=https, for=10.0.0.2' })).toBe('2001:db8::9');
  // XFF outranks the single-value headers, which a passing proxy does not overwrite.
  expect(at({ 'x-forwarded-for': '203.0.113.5', 'cf-connecting-ip': '198.51.100.3', 'x-plausible-ip': '198.51.100.2' })).toBe('203.0.113.5');
  // Single-value headers prove nothing: X-Plausible-IP and B-Forwarded-For are ignored, and
  // CF-Connecting-IP counts only at a Cloudflare hop (none is listed here).
  expect(at({ 'x-plausible-ip': '198.51.100.2', 'cf-connecting-ip': '198.51.100.3' })).toBe('127.0.0.1');
  expect(at({ 'cf-connecting-ip': '2001:db8::3', 'b-forwarded-for': '198.51.100.4', 'x-forwarded-for': '10.0.0.2' })).toBe('10.0.0.2');
  expect(at({ 'b-forwarded-for': '198.51.100.4, 10.0.0.1' })).toBe('127.0.0.1');
  // An all-trusted chain (an intranet visitor) yields its farthest hop; a broken one stops at the last valid hop.
  expect(at({ 'x-forwarded-for': '192.168.1.20, 10.0.0.2' })).toBe('192.168.1.20');
  expect(at({ 'x-forwarded-for': 'garbage, 10.0.0.2' })).toBe('10.0.0.2');
  expect(at({ 'x-forwarded-for': 'garbage' })).toBe('127.0.0.1');
  // Berth's edge-resolved address leads, from a trusted peer, when GEO_HEADERS names berth.
  expect(at({ 'x-berth-client-ip': '203.0.113.8', 'x-forwarded-for': '203.0.113.5' }, '10.0.0.9', true)).toBe('203.0.113.8');
  expect(at({ 'x-berth-client-ip': '203.0.113.8', 'x-forwarded-for': '203.0.113.5' }, '10.0.0.9')).toBe('203.0.113.5');
  // Behind Cloudflare and a local proxy, the cloudflare keyword skips the edge hop.
  const chain = { 'x-forwarded-for': '198.51.100.1, 203.0.113.5, 172.70.1.1', 'cf-connecting-ip': '203.0.113.5' };
  expect(clientAddress(new Request('https://c.test/', { headers: chain }), '127.0.0.1', false, parseTrustedProxies('loopback'))).toBe('172.70.1.1');
  expect(clientAddress(new Request('https://c.test/', { headers: chain }), '127.0.0.1', false, parseTrustedProxies('loopback,cloudflare'))).toBe('203.0.113.5');
  // nginx overwriting XFF with $remote_addr behind Cloudflare: the edge hop is trusted, so CF-Connecting-IP applies.
  const overwritten = { 'x-forwarded-for': '172.70.1.1', 'cf-connecting-ip': '203.0.113.5' };
  expect(clientAddress(new Request('https://c.test/', { headers: overwritten }), '127.0.0.1', false, parseTrustedProxies('loopback,cloudflare'))).toBe('203.0.113.5');
  expect(clientAddress(new Request('https://c.test/', { headers: { 'x-forwarded-for': '198.51.100.66', 'cf-connecting-ip': '203.0.113.5' } }), '127.0.0.1', false, parseTrustedProxies('loopback,cloudflare'))).toBe('198.51.100.66');
  // Directly from Cloudflare's edge (IPv6), and a request bypassing it.
  expect(clientAddress(new Request('https://c.test/', { headers: chain }), '2606:4700::1', false, parseTrustedProxies('cloudflare'))).toBe('203.0.113.5');
  expect(clientAddress(new Request('https://c.test/', { headers: chain }), '198.51.100.77', false, parseTrustedProxies('cloudflare'))).toBe('198.51.100.77');
  // Unset keeps Plausible's order exactly.
  expect(clientAddress(new Request('https://c.test/', { headers: chain }), '198.51.100.77', false, null)).toBe('203.0.113.5');
});

test('with TRUSTED_PROXIES, a client cannot choose its address through single-value headers', () => {
  // Cloudflare, then nginx overwriting X-Forwarded-For with $remote_addr: both pass a client-sent X-Plausible-IP through.
  const resolve = (headers: Record<string, string>, list = 'loopback,cloudflare', peer = '127.0.0.1') =>
    clientAddress(new Request('https://c.test/', { headers }), peer, false, parseTrustedProxies(list));
  expect(resolve({ 'x-forwarded-for': '172.70.1.1', 'cf-connecting-ip': '203.0.113.5', 'x-plausible-ip': '6.6.6.6' })).toBe('203.0.113.5');
  expect(resolve({ 'x-forwarded-for': '172.70.1.1', 'cf-connecting-ip': '203.0.113.5', 'b-forwarded-for': '6.6.6.6' })).toBe('203.0.113.5');
  // Bypassing Cloudflare: nginx names the real peer; forged single-value headers change nothing.
  expect(resolve({ 'x-forwarded-for': '198.51.100.66', 'cf-connecting-ip': '6.6.6.6', 'x-plausible-ip': '6.6.6.7' })).toBe('198.51.100.66');
  // An intranet chain ignores CF-Connecting-IP without a Cloudflare hop.
  expect(resolve({ 'x-forwarded-for': '10.0.0.2', 'cf-connecting-ip': '6.6.6.6', 'x-plausible-ip': '6.6.6.7' }, 'loopback,private')).toBe('10.0.0.2');
  // Without TRUSTED_PROXIES the Plausible order is unchanged.
  expect(clientAddress(new Request('https://c.test/', { headers: { 'x-forwarded-for': '172.70.1.1', 'cf-connecting-ip': '203.0.113.5', 'x-plausible-ip': '6.6.6.6' } }), '127.0.0.1')).toBe('6.6.6.6');
});

test('with TRUSTED_PROXIES, a Cloudflare hop ends the walk at CF-Connecting-IP, so another Worker cannot choose the address', () => {
  // Any Cloudflare customer's Worker connects from Cloudflare's ranges and writes its own X-Forwarded-For;
  // Cloudflare sets CF-Connecting-IP to the Workers address, which the Worker cannot override.
  const worker = '2a06:98c0:3600::103';
  const forged = { 'x-forwarded-for': '6.6.6.6, 104.16.1.1', 'cf-connecting-ip': worker };
  const trusted = parseTrustedProxies('loopback,cloudflare')!;
  for (const [headers, peer] of [[forged, '127.0.0.1'], [{ 'x-forwarded-for': '6.6.6.6', 'cf-connecting-ip': worker }, '104.16.1.1']] as const) {
    const request = new Request('https://c.test/api/event', { headers });
    expect(clientAddress(request, peer, false, trusted)).toBe(worker);
    expect(peerAddress(request, peer, false, trusted)).toBe(worker);
    // A Workers address is not a visitor Cloudflare located: its location headers are not read.
    expect(resolveClient(request, peer, false, trusted)).toEqual({ address: worker, edgeHeaders: true, cloudflare: false });
  }
  // A real visitor through Cloudflare: CF-Connecting-IP, whatever the chain left of the edge says.
  const visitor = new Request('https://c.test/', { headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.5, 172.70.1.1', 'cf-connecting-ip': '203.0.113.9' } });
  expect(resolveClient(visitor, '127.0.0.1', false, trusted)).toEqual({ address: '203.0.113.9', edgeHeaders: true, cloudflare: true });
  expect(peerAddress(visitor, '127.0.0.1', false, trusted)).toBe('203.0.113.9');
  // Without CF-Connecting-IP the Cloudflare hop itself is used, never the chain beyond it.
  const missing = new Request('https://c.test/', { headers: { 'x-forwarded-for': '6.6.6.6, 172.70.1.1' } });
  expect(resolveClient(missing, '127.0.0.1', false, trusted)).toEqual({ address: '172.70.1.1', edgeHeaders: true, cloudflare: false });
  expect(peerAddress(missing, '127.0.0.1', false, trusted)).toBe('172.70.1.1');
  // A bypassing request keeps its own address for rate limits.
  expect(peerAddress(new Request('https://c.test/', { headers: { 'x-forwarded-for': '6.6.6.6, 198.51.100.66', 'cf-connecting-ip': '6.6.6.7' } }), '127.0.0.1', false, trusted)).toBe('198.51.100.66');
});

test('with TRUSTED_PROXIES, Cloudflare location headers count only when a Cloudflare hop saw the visitor', () => {
  const resolve = (headers: Record<string, string>, list: string, peer = '127.0.0.1') =>
    resolveClient(new Request('https://c.test/', { headers }), peer, false, parseTrustedProxies(list));
  const viaCloudflare = { 'x-forwarded-for': '172.70.1.1', 'cf-connecting-ip': '203.0.113.5', 'cf-ipcountry': 'US' };
  expect(resolve(viaCloudflare, 'loopback,cloudflare').cloudflare).toBe(true);
  // Cloudflare's ranges listed explicitly rather than by keyword.
  expect(resolve(viaCloudflare, 'loopback,172.64.0.0/13')).toEqual({ address: '203.0.113.5', edgeHeaders: true, cloudflare: true });
  // A client reaching nginx directly: the hop that saw it is loopback, not Cloudflare.
  expect(resolve({ 'x-forwarded-for': '198.51.100.66', 'cf-ipcountry': 'KP' }, 'loopback,cloudflare')).toEqual({ address: '198.51.100.66', edgeHeaders: true, cloudflare: false });
  expect(resolve({ 'cf-ipcountry': 'KP' }, 'loopback,cloudflare').cloudflare).toBe(false);
  // Cloudflare not listed: its edge is the client, and no Cloudflare hop is trusted.
  expect(resolve(viaCloudflare, 'loopback')).toEqual({ address: '172.70.1.1', edgeHeaders: true, cloudflare: false });
  // Directly from Cloudflare's edge.
  expect(resolve({ 'cf-connecting-ip': '2001:db8::5' }, 'cloudflare', '2606:4700::1')).toEqual({ address: '2001:db8::5', edgeHeaders: true, cloudflare: true });
  // An unlisted peer: no edge header at all.
  expect(resolve(viaCloudflare, 'loopback', '198.51.100.9')).toEqual({ address: '198.51.100.9', edgeHeaders: false, cloudflare: false });
  // Without TRUSTED_PROXIES every configured source may be read, as before.
  expect(resolveClient(new Request('https://c.test/', { headers: { 'cf-ipcountry': 'US' } }), '198.51.100.9')).toEqual({ address: '198.51.100.9', edgeHeaders: true, cloudflare: true });
});

test('IPv6 zone IDs are not addresses and never fail a request', () => {
  expect(canonicalAddress('fe80::1%eth0')).toBe('unknown');
  const at = (headers: Record<string, string>, trusted = null as ReturnType<typeof parseTrustedProxies>) =>
    clientAddress(new Request('https://c.test/api/event', { headers }), '127.0.0.1', false, trusted);
  expect(at({ 'x-plausible-ip': 'fe80::1%x' })).toBe('127.0.0.1');
  expect(at({ 'x-forwarded-for': '[fe80::1%eth0]:443' })).toBe('127.0.0.1');
  expect(at({ forwarded: 'for="[fe80::1%eth0]"' }, parseTrustedProxies('loopback'))).toBe('127.0.0.1');
  expect(at({ 'x-forwarded-for': 'fe80::1%eth0, 10.0.0.2' }, parseTrustedProxies('loopback,private'))).toBe('10.0.0.2');
  expect(clientAddress(new Request('https://c.test/'), 'fe80::1%eth0')).toBe('unknown');
  expect(peerAddress(new Request('https://c.test/', { headers: { 'x-forwarded-for': 'fe80::1%eth0' } }), '127.0.0.1', true)).toBe('127.0.0.1');
  expect(peerAddress(new Request('https://c.test/', { headers: { 'x-forwarded-for': 'fe80::1%eth0' } }), '127.0.0.1', false, parseTrustedProxies('loopback'))).toBe('127.0.0.1');
  expect(() => parseTrustedProxies('loopback,fe80::1%eth0')).toThrow('TRUSTED_PROXIES: invalid entry "fe80::1%eth0"');
  expect(() => parseTrustedProxies('fe80::%eth0/64')).toThrow('TRUSTED_PROXIES: invalid entry "fe80::%eth0/64"');
});

test('with TRUSTED_PROXIES, authentication rate limits take the rightmost untrusted hop whatever TRUST_PROXY says', () => {
  const trusted = parseTrustedProxies('10.0.0.0/8, fd00::/8')!;
  const at = (xff: string | undefined, peer: string | undefined, trustProxy = false) =>
    peerAddress(new Request('https://collector.test/api/auth/sign-in/email', { headers: xff ? { 'x-forwarded-for': xff } : {} }), peer, trustProxy, trusted);
  for (const trustProxy of [false, true]) {
    expect(at('198.51.100.1', '203.0.113.9', trustProxy)).toBe('203.0.113.9');
    expect(at('198.51.100.1, 203.0.113.5, 10.0.0.2', '10.0.0.1', trustProxy)).toBe('203.0.113.5');
    expect(at('198.51.100.1, ::ffff:203.0.113.5', 'fd00::1', trustProxy)).toBe('203.0.113.5');
    expect(at('10.9.9.9', '10.0.0.1', trustProxy)).toBe('10.9.9.9');
    expect(at(undefined, '::ffff:10.0.0.1', trustProxy)).toBe('10.0.0.1');
  }
  expect(at('198.51.100.1', undefined)).toBe('unknown');
});

test('identity partitions by registrable root domain like Plausible',()=>{
  expect(rootDomain('docs.example.com')).toBe('example.com');
  expect(rootDomain('shop.example.co.uk')).toBe('example.co.uk');
  expect(rootDomain('alice.github.io')).toBe('alice.github.io');
  expect(rootDomain('192.0.2.1')).toBe('192.0.2.1');
  expect(rootDomain('localhost')).toBe('localhost');
});

test('equivalent network addresses produce the same cookieless visitor',()=>{
  for(const ip of ['192.0.2.1','::ffff:192.0.2.1','0:0:0:0:0:ffff:c000:0201']) expect(canonicalAddress(ip)).toBe('192.0.2.1');
  expect(canonicalAddress('2001:0db8:0:0:0:0:0:1')).toBe('2001:db8::1');
  expect(canonicalAddress('untrusted')).toBe('unknown');
});

test('campaign/ref/source attribution follows precedence without inventing UTM parameters',()=>{
 for(const [query,source] of [['?ref=partner','partner'],['?source=email&ref=partner','email'],['?utm_source=ads&source=email','ads']]){
  const event=parseEvent({n:'pageview',d:'site.test',u:'https://site.test/'+query,r:'https://external.test/'});
  expect(dimensions(event,'').source).toBe(source!);
  if(!query!.includes('utm_source'))expect(event.utmSource).toBe('');
 }
});
