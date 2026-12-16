import { expect, test } from 'bun:test';
import { createAnalyticsClient, formatServerTiming } from './analytics';
import type { ServerConfig } from '../types';
const cfg={analyticsUrl:'http://analytics.test',internalSecret:'test-only'} as ServerConfig;
function harness(respond: (path: string, attempt: number) => Response) {
  let time=0, calls=0; const bodies:unknown[]=[];
  const api=createAnalyticsClient(cfg, {now:()=>time,sleep:async ms=>{time+=ms;},fetch:(async (url, options)=>{
    bodies.push(options?.body); return respond(new URL(String(url)).pathname, ++calls);
  })});
  return {api, calls:()=>calls, time:()=>time, bodies};
}
const disconnected=()=>{throw Object.assign(new Error('connection lost'),{code:'ECONNREFUSED'});};
test('read-only report survives writer handover with identical query',async()=>{
  const h=harness((_p,n)=>n<4?disconnected():Response.json({visitors:42}));
  expect(await h.api('/overview',{siteId:'a',start:100})).toEqual({visitors:42});
  expect(h.calls()).toBe(4); expect(new Set(h.bodies).size).toBe(1);
});
test('independent overview and current-visitor cards retain bounded handover retries', async () => {
  for (const path of ['/overview-card', '/overview-totals', '/current-visitors']) {
    const h = harness((_p, attempt) => attempt < 3 ? disconnected() : Response.json({ value: 42 }));
    expect(await h.api(path, { siteId: 'a', start: 100, end: 200 })).toEqual({ value: 42 });
    expect(h.calls()).toBe(3);
    expect(new Set(h.bodies).size).toBe(1);
    const unavailable = harness(disconnected);
    await expect(unavailable.api(path, {})).rejects.toMatchObject({ status: 503 });
    expect(unavailable.time()).toBe(20000);
  }
});
test('mutation is never replayed after an ambiguous connection failure',async()=>{
  const h=harness(disconnected); await expect(h.api('/imports/publish',{id:'a'})).rejects.toMatchObject({status:503}); expect(h.calls()).toBe(1);
});
test('handover retries stop at the original deadline',async()=>{
  const h=harness(disconnected); await expect(h.api('/summary',{})).rejects.toMatchObject({status:503}); expect(h.time()).toBe(20000);
});
test('HTTP query errors and timeouts are not retried',async()=>{
  const h=harness(()=>Response.json({error:'invalid filter'},{status:400}));
  await expect(h.api('/overview',{})).rejects.toMatchObject({status:400});expect(h.calls()).toBe(1);
  const t=harness(()=>{throw new DOMException('timed out','TimeoutError');});
  await expect(t.api('/overview',{})).rejects.toMatchObject({status:503});expect(t.calls()).toBe(1);
});
test('waiting retries are bounded and slots release after recovery',async()=>{
 let recover=false;const sleepers:Array<()=>void>=[];
 const api=createAnalyticsClient(cfg,{now:Date.now,sleep:()=>new Promise<void>(r=>sleepers.push(r)),fetch:(async()=>recover?Response.json({ok:true}):disconnected())});
 const pending=Array.from({length:64},()=>api('/overview',{}));
 await new Promise(r=>setTimeout(r,0));
 await expect(api('/overview',{})).rejects.toMatchObject({status:503});
 recover=true;sleepers.forEach(r=>r());await Promise.all(pending);
 expect(await api('/overview',{})).toEqual({ok:true});
});
test('caller cancellation stays distinct from an unavailable service during fetch and body reads', async () => {
  for (const phase of ['fetch', 'body'] as const) {
    const controller = new AbortController();
    const api = createAnalyticsClient(cfg, {
      now: Date.now,
      sleep: async () => {},
      fetch: async () => {
        if (phase === 'fetch') {
          controller.abort();
          throw new DOMException('cancelled', 'AbortError');
        }
        return new Response(new ReadableStream({
          pull(stream) {
            controller.abort();
            stream.error(new DOMException('cancelled', 'AbortError'));
          },
        }));
      },
    });
    await expect(api('/stats/query', {}, { signal: controller.signal, maxBytes: 1024 }))
      .rejects.toMatchObject({ status: 408, message: 'Query cancelled' });
  }
});

test('formatServerTiming allowlists internal duckdb metrics and strips proxy headers; maxBytes emits onTiming', async () => {
  expect(
    formatServerTiming({
      analyticsMs: 12.34,
      upstreamServerTiming: 'internal-host;desc="node-1.local", duckdb-wait;dur=0.4, proxy;dur=99.9, duckdb;dur=4.2',
    }),
  ).toBe('analytics;dur=12.3, duckdb-wait;dur=0.4, duckdb;dur=4.2');

  let receivedTiming: { analyticsMs: number; upstreamServerTiming: string | null } | undefined;
  const api = createAnalyticsClient(cfg, {
    now: Date.now,
    sleep: async () => {},
    fetch: async () =>
      new Response(JSON.stringify({ ok: true }), {
        headers: { 'content-type': 'application/json', 'server-timing': 'duckdb-wait;dur=0.1, duckdb;dur=1.5' },
      }),
  });
  expect(await api('/overview', {}, { maxBytes: 1024, onTiming: (t) => { receivedTiming = t; } })).toEqual({ ok: true });
  expect(receivedTiming?.upstreamServerTiming).toBe('duckdb-wait;dur=0.1, duckdb;dur=1.5');
});

test('all read-only report/metadata routes retry transient keep-alive resets (including wrapped cause.code)', async () => {
  for (const path of [
    '/web-vitals', '/web-vitals/breakdown', '/errors', '/errors/issue', '/bots/crawls',
    '/lifecycle/cold-stats', '/imports/check', '/imports/list', '/imports/report',
    '/ce-imports/configuration', '/ce-imports/list',
  ]) {
    let time = 0, calls = 0;
    const seenKeepalive: unknown[] = [];
    const api = createAnalyticsClient(cfg, {
      now: () => time,
      sleep: async (ms) => { time += ms; },
      fetch: async (_url, options) => {
        seenKeepalive.push((options as RequestInit & { keepalive?: boolean })?.keepalive);
        if (++calls === 1) {
          throw new TypeError('socket closed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) });
        }
        return Response.json({ ok: true, path });
      },
    });
    expect(await api(path, { teamId: 't1' })).toEqual({ ok: true, path });
    expect(calls).toBe(2);
    expect(seenKeepalive.every(v => v === undefined)).toBe(true);
  }
});

test('mutations disable HTTP keep-alive reuse and mid-body stream resets map cleanly to 503', async () => {
  let seenInit: RequestInit | undefined;
  const mutationApi = createAnalyticsClient(cfg, {
    now: Date.now,
    sleep: async () => {},
    fetch: async (_url, options) => {
      seenInit = options;
      return Response.json({ ok: true });
    },
  });
  expect(await mutationApi('/imports/publish', { id: 'imp-1' })).toEqual({ ok: true });
  expect((seenInit as RequestInit & { keepalive?: boolean })?.keepalive).toBe(false);
  expect((seenInit?.headers as Record<string, string>)?.connection).toBe('close');

  const brokenBodyApi = createAnalyticsClient(cfg, {
    now: Date.now,
    sleep: async () => {},
    fetch: async () =>
      new Response(new ReadableStream({
        pull(controller) {
          controller.error(Object.assign(new TypeError('ECONNRESET'), { code: 'ECONNRESET' }));
        },
      })),
  });
  await expect(brokenBodyApi('/overview', {}, { maxBytes: 1024 })).rejects.toMatchObject({
    status: 503,
    message: 'Analytics query could not be completed',
  });
});
