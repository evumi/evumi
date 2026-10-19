import { expect, test } from 'bun:test';
import { createDelivery, DELIVERY_TTL, type DeliveryEnvironment } from './reliable-transport';
const payload = { n: 'pageview', d: 'site.test', u: 'https://site.test/entry' };
const endpoint = 'https://stats.test/api/event';
function harness(storage = new Map<string, string>(), start = 0) {
  let time = start, sequence = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const requests: { body: Record<string, any>; finish: Parameters<DeliveryEnvironment['post']>[2]; aborted: boolean }[] = [];
  const env: DeliveryEnvironment = {
    now: () => 1_800_000_000_000 + time, monotonic: () => time, uuid: () => crypto.randomUUID(), random: () => 0.5,
    storage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => { storage.set(key, value); }, removeItem: key => { storage.delete(key); } },
    later(fn, ms) { const id = ++sequence; timers.set(id, { at: time + ms, fn }); return id; },
    cancel(id) { timers.delete(id as number); },
    post(_url, body, finish) { const request = { body: JSON.parse(body), finish, aborted: false }; requests.push(request); return () => { request.aborted = true; }; },
  };
  function advance(ms: number) {
    const end = time + ms;
    for (let i = 0; i < 10000; i++) {
      const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) { time = end; return; }
      timers.delete(next[0]); time = next[1].at; next[1].fn();
    }
    throw new Error('Timer loop');
  }
  return { env, storage, requests, advance };
}
test('a lost response retries the same snapshot and identity, then sends engagement in order', () => {
  const h = harness(), delivery = createDelivery(h.env), results: unknown[] = [];
  const event = { ...payload, p: { plan: 'free' } };
  delivery.send(endpoint, event, r => results.push(r));
  event.p.plan = 'changed';
  delivery.send(endpoint, { ...payload, n: 'engagement', e: 1000, sd: 50 });
  expect(h.requests).toHaveLength(1);
  h.advance(9000);
  expect(h.requests).toHaveLength(2);
  expect(h.requests[0]!.aborted).toBe(true);
  expect(h.requests[1]!.body).toEqual({ ...h.requests[0]!.body, evumi_qt: 9000 });
  expect(h.requests[1]!.body.p.plan).toBe('free');
  h.requests[0]!.finish({ status: 202 }); // Late success after timeout must not dequeue twice.
  h.requests[1]!.finish({ status: 202 });
  h.advance(0);
  expect(h.requests[2]!.body.n).toBe('engagement');
  expect(h.requests[2]!.body.evumi_event_id).not.toBe(h.requests[1]!.body.evumi_event_id);
  h.requests[2]!.finish({ status: 202 });
  h.advance(0);
  expect(results).toEqual([{ status: 202 }]);
  expect(h.storage.size).toBe(0);
});
test('retry-after is respected; a permanent 400 is terminal and does not block later events', () => {
  const h = harness(), delivery = createDelivery(h.env), results: unknown[] = [];
  delivery.send(endpoint, payload, r => results.push(r));
  h.requests[0]!.finish({ status: 429, retryAfter: '60' });
  h.advance(59000); delivery.wake();
  expect(h.requests).toHaveLength(1);
  h.advance(1000);
  h.requests[1]!.finish({ status: 400 });
  h.advance(0);
  expect(results).toEqual([{ status: 400 }]);
  expect(h.storage.size).toBe(0);
});
test('an unacknowledged event survives reload before a new pageview, isolated by collector and site', () => {
  const first = harness(); createDelivery(first.env).send(endpoint, payload);
  const h = harness(first.storage, 2000), restored = createDelivery(h.env);
  restored.send(endpoint, { ...payload, u: 'https://site.test/next' });
  expect(h.requests[0]!.body).toEqual({ ...first.requests[0]!.body, evumi_qt: 2000 });
  h.requests[0]!.finish({ status: 202 }); h.advance(0);
  expect(h.requests[1]!.body.u).toBe('https://site.test/next');
  const other = harness(first.storage, 3000);
  createDelivery(other.env).send('https://other.test/api/event', payload);
  expect(other.requests[0]!.body.evumi_event_id).not.toBe(h.requests[1]!.body.evumi_event_id);
  expect(other.requests).toHaveLength(1);
});
test('storage failures still retry in memory; expiry is explicit and bounds an offline outage', () => {
  const h = harness(), results: any[] = [];
  h.env.storage = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('quota'); }, removeItem() {} };
  const delivery = createDelivery(h.env);
  delivery.send(endpoint, payload, r => results.push(r));
  h.requests[0]!.finish({ error: new Error('offline') });
  h.advance(1000);
  expect(h.requests).toHaveLength(2);
  h.advance(DELIVERY_TTL);
  expect(results).toHaveLength(1);
  expect(results[0].error.message).toContain('expired');
  const count = h.requests.length;
  h.advance(DELIVERY_TTL);
  expect(h.requests).toHaveLength(count);
});
test('queue capacity preserves earlier events and distinguishes legitimate identical events', () => {
  const h = harness(), delivery = createDelivery(h.env), results: any[] = [];
  for (let i = 0; i < 65; i++) delivery.send(endpoint, payload, r => results.push(r));
  expect(results).toHaveLength(1);
  expect(results[0].error.message).toContain('full');
  const saved = JSON.parse([...h.storage.values()][0]!);
  expect(saved).toHaveLength(64);
  expect(new Set(saved.map((p: any) => p.payload.evumi_event_id)).size).toBe(64);
});

test('withdrawing collection consent clears failed delivery instead of replaying it', () => {
  const h = harness(), results: any[] = [], delivery = createDelivery(h.env);
  delivery.send(endpoint, payload, r => results.push(r));
  h.requests[0]!.finish({ status: 503 });
  h.env.enabled = () => false;
  h.advance(1000);
  expect(h.requests).toHaveLength(1);
  expect(h.storage.size).toBe(0);
  expect(results).toEqual([{}]);
});


test('a sleeping or clock-adjusted tab cannot replay events past the retention limit', () => {
  const h = harness(), results: any[] = [], delivery = createDelivery(h.env);
  delivery.send(endpoint, payload, r => results.push(r));
  h.requests[0]!.finish({ status: 503 });
  const clock = h.env.now;
  h.env.now = () => clock() + DELIVERY_TTL + 1;
  delivery.wake();
  expect(h.requests).toHaveLength(1);
  expect(results[0].error.message).toContain('expired');
  expect(h.storage.size).toBe(0);
});
