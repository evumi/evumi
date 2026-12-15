import { describe, expect, test } from 'bun:test';
import { parseEvent, readEvent } from './index';
describe('Plausible event protocol', () => {
  test('accepts legacy and long-form names, domains, hashes and scalar props', () => {
    const short = parseEvent({ n: 'Signup', u: 'https://www.example.com/a%20b?q=1#hash', d: 'example.com,www.other.test', h: 1, p: { plan: 'pro', count: 3, ok: true, nested: {} } });
    expect(short.domains).toEqual(['example.com', 'other.test']);
    expect(short.pathname).toBe('/a b#hash');
    expect(short.props).toEqual({ plan: 'pro', count: '3', ok: 'true' });
    expect(parseEvent({ name: 404, url: 'https://example.com/', interactive: false }).interactive).toBe(false);
    expect(parseEvent({ name: 404, url: 'https://example.com/' }).name).toBe('404');
  });
  test('parses text/plain and beacon bodies without trusting content type', async () => {
    const event = await readEvent(new Request('https://evumi.test/api/event', { method: 'POST', body: JSON.stringify({ n: 'pageview', u: 'https://example.com' }) }));
    expect(event.name).toBe('pageview');
  });
  test('validates engagement and keeps monetary precision', () => {
    expect(() => parseEvent({ n: 'engagement', u: 'https://example.com' })).toThrow();
    expect(parseEvent({ n: 'engagement', u: 'https://example.com', sd: '120', e: '42' }).scrollDepth).toBe(100);
    expect(parseEvent({ n: 'Purchase', u: 'https://example.com', $: { amount: '900719925474.123', currency: 'usd' } }).revenue?.amount).toBe('900719925474.123');
  });
  test('rejects invalid payloads and bounds untrusted stream bodies', async () => {
    expect(() => parseEvent([])).toThrow();
    expect(() => parseEvent({ n: 'x', u: 'data:text/html,bad' })).toThrow();
    await expect(readEvent(new Request('https://evumi.test/api/event', { method: 'POST', body: 'x'.repeat(64001) }))).rejects.toThrow('too large');

    // Lying Content-Length must never bypass streaming byte bounds.
    let pulled = 0;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(16_384).fill(120));
      },
    });
    await expect(
      readEvent(new Request('https://evumi.test/api/event', {
        method: 'POST',
        headers: { 'content-length': '10' },
        body: hugeStream,
      })),
    ).rejects.toThrow('too large');
    expect(pulled).toBeLessThanOrEqual(6);

    // UTF-8 BOM handling must match across single-chunk and multi-chunk streams.
    const bomPayload = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(JSON.stringify({ n: 'pageview', u: 'https://example.com' })),
    ]);
    const multiStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bomPayload.subarray(0, 10));
        controller.enqueue(bomPayload.subarray(10));
        controller.close();
      },
    });
    const singleErr = await readEvent(new Request('https://evumi.test/api/event', { method: 'POST', body: bomPayload })).then(() => null, (e) => e.status);
    const multiErr = await readEvent(new Request('https://evumi.test/api/event', { method: 'POST', body: multiStream })).then(() => null, (e) => e.status);
    expect(singleErr).toBe(400);
    expect(multiErr).toBe(400);
  });
});

test('delivery metadata is optional for legacy clients and strictly bounded for retry clients', () => {
  const event = { n: 'pageview', u: 'https://example.com' }, id = crypto.randomUUID();
  expect(parseEvent(event).deliveryId).toBeUndefined();
  expect(parseEvent({ ...event, evumi_event_id: id, evumi_qt: 300000 })).toMatchObject({ deliveryId: id, queueTime: 300000 });
  for (const extra of [{ evumi_qt: 0 }, { evumi_event_id: id }, { evumi_event_id: 'visitor' , evumi_qt: 0 }, ...[-1, 300001, 0.5, '1000', null].map(evumi_qt => ({ evumi_event_id: id, evumi_qt }))])
    expect(() => parseEvent({ ...event, ...extra })).toThrow();
});

test('the accepted queue time equals the tracker delivery TTL that receipt deduplication relies on', async () => {
  const { DELIVERY_QUEUE_LIMIT_MS } = await import('@evumi/shared');
  const { DELIVERY_TTL } = await import('../../tracker-assets/src/reliable-transport');
  expect(DELIVERY_TTL).toBe(DELIVERY_QUEUE_LIMIT_MS);
  const event = (qt: number) => ({ n: 'pageview', u: 'https://example.com/', d: 'example.com', evumi_event_id: '0b1f0c2e-6a4b-4c8e-9d2f-3a5b7c9d1e2f', evumi_qt: qt });
  expect(parseEvent(event(DELIVERY_QUEUE_LIMIT_MS)).queueTime).toBe(DELIVERY_QUEUE_LIMIT_MS);
  expect(() => parseEvent(event(DELIVERY_QUEUE_LIMIT_MS + 1))).toThrow();
});
