import { expect, test } from 'bun:test';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';
import { join } from 'node:path';
import { evumiTransport } from '../transport-plugin';

for (const variant of ['hosted', 'compat', 'sdk']) test(`built ${variant} runtime retries pageviews and engagement through the Evumi overlay`, async () => {
  const flags = ['HASH', 'OUTBOUND_LINKS', 'EXCLUSIONS', 'COMPAT', 'LOCAL', 'MANUAL', 'FILE_DOWNLOADS', 'PAGEVIEW_PROPS', 'TAGGED_EVENTS', 'REVENUE', 'PLAUSIBLE_WEB', 'PLAUSIBLE_NPM', 'CONFIG', 'CUSTOM_PROPERTIES', 'PLAUSIBLE_LEGACY_VARIANT'];
  const enabled = new Set(['LOCAL', 'MANUAL', ...(variant === 'sdk' ? ['PLAUSIBLE_NPM', 'CONFIG'] : ['PLAUSIBLE_LEGACY_VARIANT']), ...(variant === 'compat' ? ['COMPAT'] : [])]);
  const define = Object.fromEntries(flags.map(flag => [`COMPILE_${flag}`, String(enabled.has(flag))]));
  define.COMPILE_TRACKER_SCRIPT_VERSION = '33';
  const src = join(import.meta.dir, '../vendor/src');
  const result = await build({
    ...(variant === 'sdk' ? { stdin: { contents: await Bun.file(join(src, 'plausible.js')).text() + '\nglobalThis.sdk = { init, track };', resolveDir: src, sourcefile: 'plausible.js' } } : { entryPoints: [join(src, 'plausible.js')] }),
    bundle: true, write: false, format: 'iife', target: 'es2017', plugins: [evumiTransport], define,
  });
  let time = 0, count = 0;
  const timers = new Map<number, { at: number; fn: () => void }>(), stored = new Map<string, string>(), requests: any[] = [];
  const callbacks: Record<string, (() => void)[]> = {};
  const listen = (name: string, fn: () => void) => (callbacks[name] ??= []).push(fn);
  const script = { src: 'https://collector.test/js/script.js', getAttribute: (key: string) => key === 'data-domain' ? 'site.test' : null };
  const context: any = {
    console, URL, Blob, crypto, Uint8Array, AbortController,
    performance: { now: () => time }, Date: class extends Date { static now() { return 1_800_000_000_000 + time; } },
    setTimeout(fn: () => void, ms: number) { const id = ++count; timers.set(id, { at: time + ms, fn }); return id; },
    clearTimeout(id: number) { timers.delete(id); },
    document: { currentScript: script, getElementById: () => script, body: {}, documentElement: {}, referrer: '', addEventListener: listen, visibilityState: 'visible', hasFocus: () => true },
    location: new URL('https://site.test/entry'), navigator: {}, addEventListener: listen,
    localStorage: {}, sessionStorage: { getItem: (key: string) => stored.get(key), setItem: (key: string, value: string) => stored.set(key, value), removeItem: (key: string) => stored.delete(key) },
    fetch: async (_url: string, options: any) => { requests.push(JSON.parse(options.body)); return { status: requests.length === 1 ? 503 : 202, headers: new Headers() }; },
    XMLHttpRequest: class {
      status = 0; readyState = 0; onreadystatechange?: () => void;
      open() {} setRequestHeader() {} getResponseHeader() { return null; } abort() {}
      send(body: string) { requests.push(JSON.parse(body)); this.status = requests.length === 1 ? 503 : 202; this.readyState = 4; this.onreadystatechange?.(); }
    },
  };
  context.window = context;
  runInNewContext(result.outputFiles[0]!.text, context);
  if (variant === 'sdk') context.sdk.init({ domain: 'site.test', endpoint: 'https://collector.test/api/event', captureOnLocalhost: true, autoCapturePageviews: false });
  const track = variant === 'sdk' ? context.sdk.track : context.plausible;
  track('pageview');
  for (let i = 0; i < 4; i++) await Promise.resolve();
  expect(requests).toHaveLength(1);
  expect(requests[0].evumi_event_id).toMatch(/^[0-9a-f-]{36}$/);
  const end = 2000;
  for (let i = 0; i < 30; i++) {
    const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
    if (!next) break;
    timers.delete(next[0]); time = next[1].at; next[1].fn();
    for (let j = 0; j < 4; j++) await Promise.resolve();
  }
  expect(requests).toHaveLength(2);
  expect(requests[1].evumi_event_id).toBe(requests[0].evumi_event_id);
  expect(requests[1].evumi_qt).toBeGreaterThanOrEqual(750);
  // Real upstream engagement path must use the overlay too, independently of track().
  context.document.visibilityState = 'hidden';
  for (const fn of callbacks.visibilitychange || []) fn();
  for (let i = 0; i < 4; i++) await Promise.resolve();
  expect(requests[2].n).toBe('engagement');
  expect(requests[2].evumi_event_id).not.toBe(requests[0].evumi_event_id);
  expect(stored.size).toBe(0);
});
