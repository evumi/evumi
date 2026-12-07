import { expect, test } from 'bun:test';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';
import { join } from 'node:path';
import { evumiTransport } from '../transport-plugin';

async function loadNetworking() {
  const result = await build({
    stdin: {
      contents: "import { sendRequest } from './networking'; globalThis.sendRequest = sendRequest;",
      resolveDir: import.meta.dir,
      sourcefile: 'entry.ts',
    },
    bundle: true,
    write: false,
    format: 'iife',
    target: 'es2017',
    define: { COMPILE_COMPAT: 'false' },
  });
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  const stored = new Map<string, string>();
  const context: Record<string, any> = {
    console,
    URL,
    Blob,
    crypto,
    Uint8Array,
    AbortController,
    Headers,
    performance: { now: () => 0 },
    Date,
    setTimeout,
    clearTimeout,
    document: { visibilityState: 'visible', addEventListener() {} },
    navigator: {},
    addEventListener() {},
    localStorage: {},
    sessionStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    },
    fetch: async (url: string, options: { body: string }) => {
      requests.push({ url, body: JSON.parse(options.body) });
      return { status: 202, headers: new Headers() };
    },
  };
  context.window = context;
  runInNewContext(result.outputFiles[0]!.text, context);
  const settle = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };
  return {
    sendRequest: context.sendRequest as (
      endpoint: string,
      payload: Record<string, unknown>,
      options?: { callback?: (result: { status?: number; error?: Error }) => void },
    ) => void,
    requests,
    settle,
  };
}

test('engagement inherits evumi_id from same (endpoint, domain) pageview without mutating input', async () => {
  const { sendRequest, requests, settle } = await loadNetworking();
  const endpoint = 'https://stats.test/api/event';
  const browserId = '11111111-1111-4111-8111-111111111111';
  sendRequest(endpoint, { n: 'pageview', d: 'site.test', u: 'https://site.test/', evumi_id: browserId });
  const engagement: Record<string, unknown> = { n: 'engagement', d: 'site.test', u: 'https://site.test/', e: 1200, sd: 50 };
  sendRequest(endpoint, engagement);
  await settle();
  expect(requests).toHaveLength(2);
  expect(requests[0]!.body.evumi_id).toBe(browserId);
  expect(requests[1]!.body.evumi_id).toBe(browserId);
  // Caller payload must be cloned rather than mutated in place.
  expect(engagement.evumi_id).toBeUndefined();
});

test('engagement does not leak evumi_id across domains or endpoints', async () => {
  const { sendRequest, requests, settle } = await loadNetworking();
  const endpointA = 'https://stats-a.test/api/event';
  const endpointB = 'https://stats-b.test/api/event';
  const browserId = '22222222-2222-4222-8222-222222222222';
  sendRequest(endpointA, { n: 'pageview', d: 'a.test', u: 'https://a.test/', evumi_id: browserId });
  sendRequest(endpointA, { n: 'engagement', d: 'b.test', u: 'https://b.test/', e: 500, sd: 20 });
  sendRequest(endpointB, { n: 'engagement', d: 'a.test', u: 'https://a.test/', e: 500, sd: 20 });
  await settle();
  expect(requests).toHaveLength(3);
  expect(requests[1]!.body.evumi_id).toBeUndefined();
  expect(requests[2]!.body.evumi_id).toBeUndefined();
});

test('cookieless pageview clears stored evumi_id for that (endpoint, domain) only', async () => {
  const { sendRequest, requests, settle } = await loadNetworking();
  const endpoint = 'https://stats.test/api/event';
  const idA = '33333333-3333-4333-8333-333333333333';
  const idB = '44444444-4444-4444-8444-444444444444';
  sendRequest(endpoint, { n: 'pageview', d: 'a.test', u: 'https://a.test/', evumi_id: idA });
  sendRequest(endpoint, { n: 'pageview', d: 'b.test', u: 'https://b.test/', evumi_id: idB });
  // Non-pageview event without evumi_id does not clear stored identity.
  sendRequest(endpoint, { n: 'Signup', d: 'a.test', u: 'https://a.test/' });
  sendRequest(endpoint, { n: 'engagement', d: 'a.test', u: 'https://a.test/', e: 1000, sd: 40 });
  // Cookieless pageview clears a.test identity without affecting b.test.
  sendRequest(endpoint, { n: 'pageview', d: 'a.test', u: 'https://a.test/next' });
  sendRequest(endpoint, { n: 'engagement', d: 'a.test', u: 'https://a.test/next', e: 1000, sd: 60 });
  sendRequest(endpoint, { n: 'engagement', d: 'b.test', u: 'https://b.test/', e: 1000, sd: 60 });
  await settle();
  expect(requests[3]!.body.evumi_id).toBe(idA);
  expect(requests[5]!.body.evumi_id).toBeUndefined();
  expect(requests[6]!.body.evumi_id).toBe(idB);
});

test('explicit evumi_id on engagement or updated non-engagement event is honored', async () => {
  const { sendRequest, requests, settle } = await loadNetworking();
  const endpoint = 'https://stats.test/api/event';
  const id1 = '55555555-5555-4555-8555-555555555555';
  const id2 = '66666666-6666-4666-8666-666666666666';
  const explicitId = '77777777-7777-4777-8777-777777777777';
  sendRequest(endpoint, { n: 'pageview', d: 'site.test', u: 'https://site.test/', evumi_id: id1 });
  sendRequest(endpoint, { n: 'engagement', d: 'site.test', u: 'https://site.test/', e: 400, sd: 10, evumi_id: explicitId });
  sendRequest(endpoint, { n: 'Click', d: 'site.test', u: 'https://site.test/', evumi_id: id2 });
  sendRequest(endpoint, { n: 'engagement', d: 'site.test', u: 'https://site.test/', e: 800, sd: 30 });
  await settle();
  expect(requests[1]!.body.evumi_id).toBe(explicitId);
  expect(requests[3]!.body.evumi_id).toBe(id2);
});

test('built SDK runtime attaches pageview evumi_id onto upstream engagement events', async () => {
  const flags = ['HASH', 'OUTBOUND_LINKS', 'EXCLUSIONS', 'COMPAT', 'LOCAL', 'MANUAL', 'FILE_DOWNLOADS', 'PAGEVIEW_PROPS', 'TAGGED_EVENTS', 'REVENUE', 'PLAUSIBLE_WEB', 'PLAUSIBLE_NPM', 'CONFIG', 'CUSTOM_PROPERTIES', 'PLAUSIBLE_LEGACY_VARIANT'];
  const enabled = new Set(['LOCAL', 'MANUAL', 'PLAUSIBLE_NPM', 'CONFIG']);
  const define = Object.fromEntries(flags.map(flag => [`COMPILE_${flag}`, String(enabled.has(flag))]));
  define.COMPILE_TRACKER_SCRIPT_VERSION = '33';
  const src = join(import.meta.dir, '../vendor/src');
  const result = await build({
    stdin: { contents: await Bun.file(join(src, 'plausible.js')).text() + '\nglobalThis.sdk = { init, track };', resolveDir: src, sourcefile: 'plausible.js' },
    bundle: true,
    write: false,
    format: 'iife',
    target: 'es2017',
    plugins: [evumiTransport],
    define,
  });
  const requests: Record<string, unknown>[] = [];
  const callbacks: Record<string, (() => void)[]> = {};
  const listen = (name: string, fn: () => void) => (callbacks[name] ??= []).push(fn);
  const context: Record<string, any> = {
    console,
    URL,
    Blob,
    crypto,
    Uint8Array,
    AbortController,
    Headers,
    performance: { now: () => 0 },
    Date,
    setTimeout,
    clearTimeout,
    document: { body: {}, documentElement: {}, referrer: '', addEventListener: listen, visibilityState: 'visible', hasFocus: () => true },
    location: new URL('https://site.test/entry'),
    navigator: {},
    addEventListener: listen,
    localStorage: {},
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: async (_url: string, options: { body: string }) => {
      requests.push(JSON.parse(options.body));
      return { status: 202, headers: new Headers() };
    },
  };
  context.window = context;
  runInNewContext(result.outputFiles[0]!.text, context);
  const browserId = '88888888-8888-4888-8888-888888888888';
  context.sdk.init({
    domain: 'site.test',
    endpoint: 'https://collector.test/api/event',
    captureOnLocalhost: true,
    autoCapturePageviews: false,
    transformRequest: (payload: Record<string, unknown>) => ({ ...payload, evumi_id: browserId }),
  });
  context.sdk.track('pageview');
  for (let i = 0; i < 6; i++) await Promise.resolve();
  context.document.visibilityState = 'hidden';
  for (const fn of callbacks.visibilitychange || []) fn();
  for (let i = 0; i < 6; i++) await Promise.resolve();
  expect(requests).toHaveLength(2);
  expect(requests[0]!.n).toBe('pageview');
  expect(requests[0]!.evumi_id).toBe(browserId);
  expect(requests[1]!.n).toBe('engagement');
  expect(requests[1]!.evumi_id).toBe(browserId);
});
