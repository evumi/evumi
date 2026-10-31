/**
 * Ingress cancellation probe for a disposable lab project. Never point it at production.
 *
 * Sends one dashboard page of report requests through the public HTTPS route, aborts them
 * after `--abort-ms`, and repeats. Compare the analytics health `cancelled`/`interrupted`
 * counters before and after: if the ingress propagates client disconnects, they rise by
 * roughly the number of aborted requests that had reached analytics.
 *
 * The session cookie is read from a file and never printed.
 *   bun tests/integration/ingress-cancellation.ts --base https://lab.example --site <id> --cookie-file <path>
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  base: { type: 'string' }, site: { type: 'string' }, 'cookie-file': { type: 'string' },
  rounds: { type: 'string', default: '5' }, 'abort-ms': { type: 'string', default: '30' }, days: { type: 'string', default: '365' },
} });
if (!values.base || !values.site || !values['cookie-file']) throw new Error('--base, --site and --cookie-file are required');
const base = new URL(values.base);
if (base.protocol !== 'https:') throw new Error('Probe the public HTTPS ingress');
const cookie = readFileSync(values['cookie-file'], 'utf8').trim();
const rounds = Number(values.rounds), abortMs = Number(values['abort-ms']), days = Number(values.days);
const cards = ['/reports/overview', '/reports/current-visitors', '/reports/sources', '/reports/pages', '/reports/countries', '/reports/browsers', '/reports/events', '/reports/goals'];

async function page(signal?: AbortSignal) {
  const end = Date.now(), body = JSON.stringify({ start: end - days * 86400000, end, filters: [] });
  return Promise.all(cards.map(async card => {
    const started = performance.now();
    try {
      const response = await fetch(new URL(`/api/sites/${encodeURIComponent(values.site!)}${card}`, base), {
        method: 'POST', body, signal, headers: { cookie, 'content-type': 'application/json' },
      });
      await response.arrayBuffer();
      return { card, status: response.status, ms: performance.now() - started };
    } catch (error) {
      return { card, status: (error as Error).name, ms: performance.now() - started };
    }
  }));
}

// Control: an unaborted page must succeed, otherwise counters say nothing.
const control = await page();
const failed = control.filter(r => r.status !== 200);
if (failed.length) throw new Error(`Control page failed: ${failed.map(r => `${r.card}=${r.status}`).join(', ')}`);
console.log(`control page: ${Math.max(...control.map(r => r.ms)).toFixed(0)} ms, all 200`);

let aborted = 0;
for (let i = 0; i < rounds; i++) {
  const controller = new AbortController();
  const pending = page(controller.signal);
  await Bun.sleep(abortMs); controller.abort();
  const results = await pending;
  aborted += results.filter(r => r.status === 'AbortError').length;
  // Let the disconnect travel and the gate drain before the next round.
  await Bun.sleep(2000);
}
console.log(`aborted requests: ${aborted} over ${rounds} rounds (abort after ${abortMs} ms)`);
console.log('Now read analytics health and compare cancelled + interrupted with the baseline.');
