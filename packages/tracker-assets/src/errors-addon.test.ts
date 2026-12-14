import { expect, test } from 'bun:test';
import { build } from 'esbuild';
import { createContext, runInContext } from 'node:vm';
import { evumiTransport } from '../transport-plugin';
import { hostedEntry } from '../hosted-entry';
import { errorsAddonBuild } from '../errors-build';
import { trackerAssetFiles, trackerScriptExplicitFlags } from './index';

const flags = ['HASH', 'OUTBOUND_LINKS', 'EXCLUSIONS', 'COMPAT', 'LOCAL', 'MANUAL', 'FILE_DOWNLOADS', 'PAGEVIEW_PROPS', 'TAGGED_EVENTS', 'REVENUE', 'PLAUSIBLE_WEB', 'PLAUSIBLE_NPM', 'CONFIG', 'CUSTOM_PROPERTIES', 'PLAUSIBLE_LEGACY_VARIANT'];
const define = { ...Object.fromEntries(flags.map(flag => [`COMPILE_${flag}`, String(flag === 'PLAUSIBLE_LEGACY_VARIANT')])), COMPILE_TRACKER_SCRIPT_VERSION: '33' };
// The two files the server joins for /js/script.js-errors.js, built exactly as build.ts builds them.
const [capture, addon] = await Promise.all([
  build({ stdin: hostedEntry, bundle: true, minify: true, write: false, format: 'iife', target: 'es2017', plugins: [evumiTransport], define }),
  build({ ...errorsAddonBuild, write: false }),
]).then(results => results.map(result => result.outputFiles[0]!.text) as [string, string]);

type Listener = (event?: unknown) => void;
function page({ ignore = false, src = 'https://collector.test/js/script.js', attributes = { 'data-js-errors': '' } as Record<string, string>, scriptFlags }: { ignore?: boolean; src?: string; attributes?: Record<string, string>; scriptFlags?: Record<string, boolean> } = {}) {
  const sent: Record<string, any>[] = [];
  const listeners: Record<string, Listener[]> = {};
  const on = (type: string, listener: Listener) => { (listeners[type] ??= []).push(listener); };
  const script = { src, getAttribute: (key: string) => key === 'data-domain' ? 'site.test' : attributes[key] ?? null };
  const context: any = {
    console: { ...console, warn() {} }, URL, Blob, crypto, Uint8Array, AbortController, Headers, Date, setTimeout, clearTimeout,
    performance: { now: () => 5000, getEntriesByType: () => [] },
    document: { currentScript: script, body: {}, documentElement: {}, referrer: '', visibilityState: 'visible', hasFocus: () => true, addEventListener: on, removeEventListener() {} },
    location: new URL('https://site.test/checkout?coupon=SECRET'), navigator: {}, history: { pushState() {} }, addEventListener: on, removeEventListener() {},
    localStorage: ignore ? { plausible_ignore: 'true' } : {}, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: async (_url: string, options: any) => { sent.push(JSON.parse(options.body)); return { status: 202, headers: new Headers() }; },
    ...(scriptFlags ? { __evumiScriptFlags: scriptFlags } : {}),
  };
  context.window = context;
  createContext(context);
  return {
    sent, listeners,
    run: (code: string) => runInContext(code, context),
    fire: (type: string, event: unknown) => { for (const listener of listeners[type] ?? []) listener(event); },
    settle: async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 0)); },
    errors: () => sent.filter(body => body.n === 'JavaScript Error'),
  };
}
const failure = (message: string) => ({ message, filename: 'https://site.test/app.js', lineno: 3, colno: 9, error: Object.assign(new TypeError(message), { stack: `TypeError: ${message}\n    at pay (https://site.test/app.js:3:9)` }) });

test('hosted scripts include built-in add-ons for data-attribute activation while legacy flags stay explicit', () => {
  const tail = (name: string) => trackerAssetFiles(name)?.map(path => path.split('/').slice(-2).join('/'));
  expect(tail('script.js')).toEqual(['public/script.js', 'public/errors.js', 'public/vitals.js']);
  expect(tail('script.js-errors.js')).toEqual(['public/script.js', 'public/errors.js', 'public/vitals.js']);
  expect(tail('script.web-vitals.outbound-links.js-errors.js')).toEqual(['public/script.outbound-links.js', 'public/errors.js', 'public/vitals.js']);
  expect(trackerScriptExplicitFlags('script.js')).toEqual([]);
  expect(trackerScriptExplicitFlags('script.js-errors.js')).toEqual(['js-errors']);
  expect(trackerScriptExplicitFlags('script.web-vitals.outbound-links.js-errors.js')).toEqual(['js-errors', 'web-vitals']);
  for (const name of ['script.js-errors.js-errors.js', 'script.errors.js', 'errors.js'])
    expect(trackerAssetFiles(name)).toBeNull();
});

test('the hosted script with data-js-errors sends an uncaught error once, non-interactive, through the page\'s own tracker', async () => {
  const p = page({ attributes: { 'data-js-errors': '', 'data-release': '2.3.1' } });
  p.run(capture + '\n' + addon);
  p.fire('error', failure('x is not a function'));
  p.fire('unhandledrejection', { reason: new Error('later') });
  await p.settle();
  const [first, second] = p.errors();
  expect(p.errors()).toHaveLength(2);
  expect(first!.p).toMatchObject({ type: 'TypeError', message: 'x is not a function', origin: 'own', source: 'window', release: '2.3.1', stack: 'pay /app.js:3:9' });
  expect(first!.p.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  expect(second!.p.source).toBe('promise');
  for (const body of p.errors()) {
    expect(body.i).toBe(false);
    expect(body.d).toBe('site.test');
    // The page URL travels like every hosted-script event's; nothing from it enters the error fields.
    expect(JSON.stringify(body.p)).not.toContain('SECRET');
  }
  // The page's own pageview is the only one: errors never create pageviews.
  expect(p.sent.filter(body => body.n === 'pageview')).toHaveLength(1);
});

test('error capture stays off on plain script.js without data-js-errors, honors false override, and stays compatible with legacy URLs', async () => {
  const off = page({ src: 'https://collector.test/js/script.js', attributes: {} });
  off.run(capture + '\n' + addon);
  off.fire('error', failure('ignored by default'));
  await off.settle();
  expect(off.errors()).toHaveLength(0);
  expect(off.listeners.error ?? []).toHaveLength(0);

  const disabled = page({ src: 'https://collector.test/js/script.js-errors.js', attributes: { 'data-js-errors': 'false' } });
  disabled.run(capture + '\n' + addon);
  disabled.fire('error', failure('explicitly off'));
  await disabled.settle();
  expect(disabled.errors()).toHaveLength(0);

  const legacyUrl = page({ src: 'https://collector.test/js/script.js-errors.js', attributes: {} });
  legacyUrl.run(capture + '\n' + addon);
  legacyUrl.fire('error', failure('legacy url'));
  await legacyUrl.settle();
  expect(legacyUrl.errors()).toHaveLength(1);

  const proxiedLegacy = page({ src: 'https://site.test/analytics.js', attributes: {}, scriptFlags: { 'js-errors': true } });
  proxiedLegacy.run(capture + '\n' + addon);
  proxiedLegacy.fire('error', failure('proxied legacy'));
  await proxiedLegacy.settle();
  expect(proxiedLegacy.errors()).toHaveLength(1);
});

test('a script tag included twice reports once, an opted-out visitor sends nothing, and the add-on alone does nothing', async () => {
  const twice = page();
  twice.run(capture + '\n' + addon);
  twice.run(addon);
  twice.fire('error', failure('boom'));
  await twice.settle();
  expect(twice.errors()).toHaveLength(1);

  const optedOut = page({ ignore: true });
  optedOut.run(capture + '\n' + addon);
  optedOut.fire('error', failure('boom'));
  await optedOut.settle();
  expect(optedOut.sent).toEqual([]);

  const alone = page();
  alone.run(addon);
  alone.fire('error', failure('boom'));
  await alone.settle();
  expect(alone.sent).toEqual([]);
});

test('sampling and per-page limits apply to the hosted add-on', async () => {
  const none = page({ attributes: { 'data-js-errors': 'true', 'data-error-sample-rate': '0' } });
  none.run(capture + '\n' + addon);
  none.fire('error', failure('boom'));
  await none.settle();
  expect(none.errors()).toHaveLength(0);

  const flood = page();
  flood.run(capture + '\n' + addon);
  for (let i = 0; i < 30; i++) flood.fire('error', { ...failure('same'), lineno: i + 1, error: Object.assign(new Error('same'), { stack: `Error: same\n    at f (https://site.test/app.js:${i + 1}:1)` }) });
  await flood.settle();
  expect(flood.errors()).toHaveLength(10);
});

test('the add-on stays small', () => {
  expect(Buffer.byteLength(addon)).toBeLessThan(12000);
});
