import { expect, test } from 'bun:test';
import { build } from 'esbuild';
import { createContext, runInContext } from 'node:vm';
import { evumiTransport } from '../transport-plugin';
import { hostedEntry } from '../hosted-entry';
import { vitalsAddonBuild } from '../vitals-build';
import { trackerAssetFiles } from './index';

const flags = ['HASH', 'OUTBOUND_LINKS', 'EXCLUSIONS', 'COMPAT', 'LOCAL', 'MANUAL', 'FILE_DOWNLOADS', 'PAGEVIEW_PROPS', 'TAGGED_EVENTS', 'REVENUE', 'PLAUSIBLE_WEB', 'PLAUSIBLE_NPM', 'CONFIG', 'CUSTOM_PROPERTIES', 'PLAUSIBLE_LEGACY_VARIANT'];
const define = { ...Object.fromEntries(flags.map(flag => [`COMPILE_${flag}`, String(flag === 'PLAUSIBLE_LEGACY_VARIANT')])), COMPILE_TRACKER_SCRIPT_VERSION: '33' };
// The two files the server joins for /js/script.web-vitals.js, built exactly as build.ts builds them.
const [capture, addon] = await Promise.all([
  build({ stdin: hostedEntry, bundle: true, minify: true, write: false, format: 'iife', target: 'es2017', plugins: [evumiTransport], define }),
  build({ ...vitalsAddonBuild, write: false }),
]).then(results => results.map(result => result.outputFiles[0]!.text) as [string, string]);

type Listener = (event?: unknown) => void;
function page() {
  const sent: Record<string, any>[] = [];
  const listeners: Record<string, Listener[]> = {};
  const observers: { type: string; emit: (entries: unknown[]) => void }[] = [];
  const on = (type: string, listener: Listener) => { (listeners[type] ??= []).push(listener); };
  class PerformanceObserver {
    constructor(private callback: (list: { getEntries: () => unknown[] }) => void) {}
    observe(options: { type: string }) { observers.push({ type: options.type, emit: entries => this.callback({ getEntries: () => entries }) }); }
    takeRecords() { return []; }
    disconnect() {}
  }
  const script = { src: 'https://collector.test/js/script.web-vitals.js', getAttribute: (key: string) => key === 'data-domain' ? 'site.test' : null };
  const context: any = {
    console: { ...console, warn() {} }, URL, Blob, crypto, Uint8Array, AbortController, Headers, Date, setTimeout, clearTimeout, PerformanceObserver,
    performance: { now: () => 5000, getEntriesByType: (type: string) => type === 'navigation' ? [{ entryType: 'navigation', responseStart: 180.4 }] : [] },
    document: { currentScript: script, body: {}, documentElement: {}, referrer: '', visibilityState: 'visible', hasFocus: () => true, addEventListener: on, removeEventListener() {} },
    location: new URL('https://site.test/pricing'), navigator: {}, history: { pushState() {} }, addEventListener: on, removeEventListener() {},
    localStorage: {}, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: async (_url: string, options: any) => { sent.push(JSON.parse(options.body)); return { status: 202, headers: new Headers() }; },
  };
  context.window = context;
  createContext(context);
  return {
    context, sent,
    run: (code: string) => runInContext(code, context),
    emit: (type: string, entries: unknown[]) => { for (const observer of observers) if (observer.type === type) observer.emit(entries); },
    hide() { context.document.visibilityState = 'hidden'; for (const listener of listeners.visibilitychange ?? []) listener({ timeStamp: 9000 }); },
    settle: async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 0)); },
    vitals: () => sent.filter(body => body.n === 'Web Vitals'),
  };
}

test('script names with the web-vitals flag resolve to a capture variant followed by the add-on', () => {
  const tail = (name: string) => trackerAssetFiles(name)?.map(path => path.split('/').slice(-2).join('/'));
  expect(tail('script.js')).toEqual(['public/script.js']);
  expect(tail('script.web-vitals.js')).toEqual(['public/script.js', 'public/vitals.js']);
  // The flag may stand anywhere; the variant keeps its canonical sorted name.
  for (const name of ['script.web-vitals.tagged-events.outbound-links.js', 'script.outbound-links.web-vitals.tagged-events.js', 'plausible.tagged-events.outbound-links.web-vitals.js'])
    expect(tail(name)).toEqual(['public/script.outbound-links.tagged-events.js', 'public/vitals.js']);
  expect(tail('LICENSE')).toEqual(['npm_package/LICENSE.md']);
  for (const name of ['script.web-vitals.web-vitals.js', 'script.vitals.js', 'vitals.js', 'script.constructor.js', 'script.web-vitals.js/../x', 'script.Web-Vitals.js'])
    expect(trackerAssetFiles(name)).toBeNull();
});

test('the hosted script with the add-on sends each metric once, through the page\'s own tracker', async () => {
  const p = page();
  // The server answers with the variant, a newline and the add-on.
  p.run(capture + '\n' + addon);
  p.emit('largest-contentful-paint', [{ entryType: 'largest-contentful-paint', startTime: 1834.6 }]);
  p.emit('layout-shift', [{ entryType: 'layout-shift', value: 0.0312, startTime: 300, hadRecentInput: false }]);
  p.emit('event', [{ entryType: 'event', interactionId: 7, duration: 96 }]);
  await p.settle();
  expect(p.vitals()).toEqual([]);
  p.hide();
  await p.settle();
  const samples = p.vitals();
  expect(samples.map(body => body.p).sort((a, b) => a.metric.localeCompare(b.metric))).toEqual([
    { metric: 'CLS', value: 0.0312, rating: 'good', path: '/pricing' },
    { metric: 'INP', value: 96, rating: 'good', path: '/pricing' },
    { metric: 'LCP', value: 1835, rating: 'good', path: '/pricing' },
    { metric: 'TTFB', value: 180, rating: 'good', path: '/pricing' },
  ]);
  for (const body of samples) {
    // Performance samples are not interactions: they must not turn a bounce into an engaged visit.
    expect(body.i).toBe(false);
    expect(body.d).toBe('site.test');
    expect(body.u).toBe('https://site.test/pricing');
  }
  // The page's own pageview is unaffected.
  expect(p.sent.filter(body => body.n === 'pageview')).toHaveLength(1);
});

test('a script tag included twice reports every metric once, and the add-on alone does nothing', async () => {
  const twice = page();
  twice.run(capture + '\n' + addon);
  twice.run(addon);
  twice.emit('largest-contentful-paint', [{ entryType: 'largest-contentful-paint', startTime: 900 }]);
  twice.hide();
  await twice.settle();
  expect(twice.vitals().filter(body => body.p.metric === 'LCP')).toHaveLength(1);

  const alone = page();
  alone.run(addon);
  alone.emit('largest-contentful-paint', [{ entryType: 'largest-contentful-paint', startTime: 900 }]);
  alone.hide();
  await alone.settle();
  expect(alone.sent).toEqual([]);
});

test('the add-on stays smaller than a capture variant', () => {
  expect(Buffer.byteLength(addon)).toBeLessThan(8000);
  expect(Buffer.byteLength(addon)).toBeLessThan(Buffer.byteLength(capture));
});
