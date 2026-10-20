import { expect, test } from 'bun:test';
import { build, type Plugin } from 'esbuild';
import { createContext, runInContext } from 'node:vm';
import { join } from 'node:path';
import { evumiTransport } from '../transport-plugin';
import { hostedEntry } from '../hosted-entry';

const flags = ['HASH', 'OUTBOUND_LINKS', 'EXCLUSIONS', 'COMPAT', 'LOCAL', 'MANUAL', 'FILE_DOWNLOADS', 'PAGEVIEW_PROPS', 'TAGGED_EVENTS', 'REVENUE', 'PLAUSIBLE_WEB', 'PLAUSIBLE_NPM', 'CONFIG', 'CUSTOM_PROPERTIES', 'PLAUSIBLE_LEGACY_VARIANT'];
const define = (enabled: string[]) => ({ ...Object.fromEntries(flags.map(flag => [`COMPILE_${flag}`, String(enabled.includes(flag))])), COMPILE_TRACKER_SCRIPT_VERSION: '33' });
// Plausible serves pa- scripts with its config injected into this placeholder.
const plausibleConfig: Plugin = { name: 'plausible-config', setup(b) {
  b.onLoad({ filter: /vendor\/src\/config\.js$/ }, async args => ({ loader: 'js',
    contents: (await Bun.file(args.path).text()).replace(`'<%= @config_js %>'`, `{domain:'site.test',endpoint:'https://plausible.test/api/event'}`) }));
} };
const [evumi, plausible] = await Promise.all([
  build({ stdin: hostedEntry, bundle: true, write: false, format: 'iife', target: 'es2017', plugins: [evumiTransport], define: define(['PLAUSIBLE_LEGACY_VARIANT']) }),
  build({ entryPoints: [join(import.meta.dir, '../vendor/src/plausible.js')], bundle: true, write: false, format: 'iife', target: 'es2017', plugins: [plausibleConfig], define: define(['PLAUSIBLE_WEB', 'CUSTOM_PROPERTIES']) }),
]).then(results => results.map(result => result.outputFiles[0]!.text) as [string, string]);
const snippet = await Bun.file(join(import.meta.dir, '../vendor/src/web-snippet.js')).text();

function page() {
  const requests: string[] = [];
  const script = { src: 'https://collector.test/js/script.js', getAttribute: (key: string) => key === 'data-domain' ? 'site.test' : null };
  const context: any = {
    console: { ...console, warn() {} }, URL, Blob, crypto, Uint8Array, AbortController, Headers, performance, Date, setTimeout, clearTimeout,
    document: { currentScript: script, body: {}, documentElement: {}, referrer: '', visibilityState: 'visible', hasFocus: () => true, addEventListener() {} },
    location: new URL('https://site.test/entry'), navigator: {}, history: { pushState() {} }, addEventListener() {},
    localStorage: {}, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: async (url: string, options: any) => {
      requests.push(`${new URL(url).host} ${JSON.parse(options.body).n}`);
      return { status: 202, headers: new Headers() };
    },
  };
  context.window = context;
  createContext(context);
  const run = (code: string) => runInContext(code, context);
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
  return { run, settle, requests, context };
}
const sorted = (requests: string[]) => [...requests].sort();

test('Evumi loaded before Plausible pa- script: Plausible still initializes and both receive goals', async () => {
  const p = page();
  p.run(snippet + '\nplausible.init();\nplausible("Early");');
  p.run(evumi);
  p.run('plausible("Middle")');
  p.run(plausible);
  p.run('plausible("Late")');
  await p.settle();
  expect(sorted(p.requests)).toEqual(sorted([
    'collector.test Early', 'collector.test pageview', 'collector.test Middle', 'collector.test Late',
    'plausible.test Early', 'plausible.test pageview', 'plausible.test Middle', 'plausible.test Late',
  ]));
  expect(p.context.plausible.l).toBe(true);
});

test('Evumi script tag before the Plausible snippet: no Evumi re-initialization and Plausible still loads', async () => {
  const p = page();
  p.run(evumi);
  p.run(snippet + '\nplausible.init();\nplausible("Early");');
  p.run(plausible);
  p.run('plausible("Late")');
  await p.settle();
  expect(sorted(p.requests)).toEqual(sorted([
    'collector.test pageview', 'collector.test Early', 'collector.test Late',
    'plausible.test pageview', 'plausible.test Early', 'plausible.test Late',
  ]));
});

test('Plausible loaded before Evumi: manual goals are not hijacked from Plausible', async () => {
  const p = page();
  p.run(snippet + '\nplausible.init();');
  p.run(plausible);
  p.run(evumi);
  p.run('plausible("Signup", { props: { plan: "pro" } })');
  await p.settle();
  expect(sorted(p.requests)).toEqual(sorted(['plausible.test pageview', 'collector.test pageview', 'plausible.test Signup', 'collector.test Signup']));
});

test('Evumi alone keeps the legacy queue snippet and window.plausible API', async () => {
  const p = page();
  p.run('window.plausible = window.plausible || function() { (window.plausible.q = window.plausible.q || []).push(arguments) }; plausible("Queued");');
  p.run(evumi);
  p.run('plausible("Direct")');
  await p.settle();
  expect(sorted(p.requests)).toEqual(sorted(['collector.test Queued', 'collector.test pageview', 'collector.test Direct']));
  expect(typeof p.context.plausible).toBe('function');
  expect(p.context.plausible.l).toBe(true);
});
