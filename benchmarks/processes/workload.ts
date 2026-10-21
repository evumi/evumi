/** Synthetic analytics-only benchmark. Never connects to the public collector. */
import { IngestQueue, redis } from '@evumi/queue';
import type { Receipt } from '@evumi/shared';

const count = Number(process.env.BENCH_PROCESSES);
if (![1, 2, 4].includes(count) || process.env.BENCH_ISOLATED !== 'yes')
  throw new Error('Use the isolated process benchmark runner');
const secret = process.env.INTERNAL_API_SECRET!;
const seconds = Number(process.env.BENCH_SECONDS || 60);
const seedSize = Number(process.env.BENCH_SEED || 400000);
const rates = (process.env.BENCH_RATES || '100,300,600').split(',').map(Number);
const readers = Number(process.env.BENCH_READERS || 8);
const scenario = process.env.BENCH_SCENARIO || 'balanced';
const epoch = Date.UTC(2026, 9, 1);
const teams = 8, siteCount = 16;
const shard = (team: number) => team % count;
const sites = Array.from({ length: siteCount }, (_, i) => ({
  team: Math.floor(i / 2), teamId: `process-bench-team-${Math.floor(i / 2)}`,
  siteId: `process-bench-site-${i}`,
}));
const queues = Array.from({ length: count }, (_, i) => new IngestQueue(`redis://redis:6379/${i}`));
const monitors = Array.from({ length: count }, (_, i) => redis(`redis://redis:6379/${i}`));
monitors.forEach(m => m.on('error', () => {}));
type Expected = { events: number; pageviews: number; visitors: number; visits: number };
const expected: Expected[] = sites.map(() => ({ events: 0, pageviews: 0, visitors: 0, visits: 0 }));
const next = sites.map(() => 0);
const visitorSets = sites.map(() => new Set<string>());
function receipt(siteIndex: number): Receipt {
  const s = sites[siteIndex]!, n = next[siteIndex]!++;
  const visitorId = `${s.siteId}-visitor-${Math.floor(n / 5)}`;
  return {
    id: `${s.siteId}-event-${n}`, teamId: s.teamId, siteId: s.siteId,
    sequence: String(n + 1), receivedAt: epoch + n * 10,
    visitorId, previousVisitorId: visitorId,
    name: n % 5 === 4 ? 'Generate' : 'pageview',
    hostname: `s${siteIndex}.benchmark.test`, pathname: `/page/${n % 100}`,
    referrer: '', source: '', props: { plan: n % 2 ? 'free' : 'pro' },
    interactive: true, scrollDepth: null, engagementTime: 0, trackerVersion: 1,
    utmSource: '', utmMedium: '', utmCampaign: '', utmContent: '', utmTerm: '',
    browser: 'Chrome', os: 'Linux', device: 'Desktop', country: 'US', revenue: null,
  };
}
function accepted(site: number, events: Receipt[]) {
  const e = expected[site]!;
  for (const event of events) {
    e.events++; e.pageviews += Number(event.name === 'pageview');
    visitorSets[site]!.add(event.visitorId);
  }
  e.visitors = e.visits = visitorSets[site]!.size;
}
const scope = (site: number) => ({ ...sites[site]!, start: epoch, end: epoch + 86400000 * 14,
  timezone: 'UTC', interval: 'day', includeImported: false });
async function request(site: number, path: string, extra = {}) {
  const response = await fetch(`http://analytics-${shard(sites[site]!.team)}:8788${path}`, {
    method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ...scope(site), ...extra }), signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
  return response.json() as Promise<any>;
}
async function status() {
  const rows = await Promise.all(queues.map(q => q.status()));
  return { pending: rows.reduce((s, r) => s + r.pending, 0), failed: rows.reduce((s, r) => s + r.failed, 0),
    blocked: rows.reduce((s, r) => s + r.blockedQueues, 0) };
}
async function drain() {
  const start = performance.now();
  while (performance.now() - start < 120000) {
    const state = await status();
    if (state.failed || state.blocked) throw new Error('Failed or blocked queue');
    if (!state.pending) return performance.now() - start;
    await Bun.sleep(100);
  }
  throw new Error('Queue did not drain in 120 seconds');
}
async function reconcile() {
  const rows = [];
  for (let i = 0; i < siteCount; i++) {
    const actual = await request(i, '/overview');
    const match = (Object.keys(expected[i]!) as (keyof Expected)[]).every(key => actual[key] === expected[i]![key]);
    rows.push({ siteId: sites[i]!.siteId, expected: expected[i], actual: {
      events: actual.events, pageviews: actual.pageviews, visitors: actual.visitors, visits: actual.visits,
    }, match });
  }
  // A site ID from another team must not leak into the selected team's reports.
  const isolation = await request(0, '/overview', { siteId: sites[2]!.siteId });
  if (rows.some(r => !r.match) || isolation.events !== 0) throw new Error(`Reconciliation failed: ${JSON.stringify(rows)}`);
  return rows;
}
function distribution(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const p = (q: number) => sorted.length ? sorted[Math.max(0, Math.ceil(sorted.length * q) - 1)]! : null;
  return { samples: sorted.length, p50: p(.5), p95: p(.95), p99: p(.99), max: p(1) };
}
function selectSite(n: number) {
  if (scenario === 'hot' && n % 10 < 8) return n % 2;
  if (scenario === 'hot') return 2 + Math.floor(n / 10) % 14;
  return n % siteCount;
}
async function oldestQueueMs() {
  const ages = await Promise.all(monitors.map(async m => {
    const names = await m.zrange('evumi-ingest-v2:queues', 0, -1);
    const values = await Promise.all(names.map(async name => {
      const id = await m.lindex(`bull:${name}:ingest-order`, 0);
      const time = id ? Number(await m.hget(`bull:${name}:${id}`, 'timestamp')) : 0;
      return time ? Math.max(0, Date.now() - time) : 0;
    }));
    return Math.max(0, ...values);
  }));
  return Math.max(0, ...ages);
}
async function stage(rate: number) {
  const queryTimes: number[] = [], intakeTimes: number[] = [], scheduledTimes: number[] = [];
  const hotQueryTimes: number[] = [], coldQueryTimes: number[] = [];
  const errors: Record<string, number> = {};
  const error = (value: unknown) => { const key = value instanceof Error ? value.message : 'unknown'; errors[key] = (errors[key] || 0) + 1; };
  const pending = new Set<Promise<void>>();
  let acceptedEvents = 0, rejected = 0, omitted = 0, running = true, maxPending = 0, maxAgeMs = 0;
  const startedAt = Date.now(), start = performance.now(), end = start + seconds * 1000;
  const monitor = (async () => {
    while (running) {
      const state = await status(); maxPending = Math.max(maxPending, state.pending);
      maxAgeMs = Math.max(maxAgeMs, await oldestQueueMs());
      await Bun.sleep(500);
    }
  })();
  const querying = Array.from({ length: readers }, (_, reader) => (async () => {
    let n = reader;
    while (running) {
      const site = selectSite(n++), begin = performance.now();
      try {
        if (n % 5 === 0) await request(site, '/overview');
        else await request(site, '/breakdown', { dimension: ['page', 'source', 'browser', 'country'][n % 4], limit: 9 });
        const ms = performance.now() - begin;
        queryTimes.push(ms); (site < 2 ? hotQueryTimes : coldQueryTimes).push(ms);
      } catch (e) { error(e); }
    }
  })());
  const offered = Math.floor(rate * seconds);
  for (let n = 0; n < offered; n++) {
    const due = start + n * 1000 / rate;
    if (due > performance.now()) await Bun.sleep(due - performance.now());
    if (performance.now() >= end || pending.size >= 128) { omitted++; continue; }
    const site = selectSite(n), event = receipt(site), begin = performance.now();
    const operation = queues[shard(sites[site]!.team)]!.enqueue([event]).then(() => {
      accepted(site, [event]); acceptedEvents++;
      intakeTimes.push(performance.now() - begin); scheduledTimes.push(performance.now() - due);
    }).catch(e => { rejected++; error(e); }).finally(() => pending.delete(operation));
    pending.add(operation);
  }
  if (end > performance.now()) await Bun.sleep(end - performance.now());
  running = false;
  await Promise.all([...pending, ...querying, monitor]);
  const intakeFinishedAt = Date.now(), intakeCompletedMs = performance.now() - start;
  const drainMs = await drain();
  const drainedAt = Date.now();
  const reconciliation = await reconcile();
  return { rate, seconds, startedAt, intakeFinishedAt, drainedAt, offered, acceptedEvents, rejected, omitted,
    acceptedPerSecond: acceptedEvents / (intakeCompletedMs / 1000),
    queryPerSecond: queryTimes.length / (intakeCompletedMs / 1000),
    intakeMs: distribution(intakeTimes), scheduledIntakeMs: distribution(scheduledTimes),
    queryMs: distribution(queryTimes), hotTeamQueryMs: distribution(hotQueryTimes),
    otherTeamsQueryMs: distribution(coldQueryTimes), errors, maxPendingBatches: maxPending,
    sampledOldestQueueMs: maxAgeMs, drainMs, reconciliation,
    passed: rejected === 0 && omitted === 0 && !Object.keys(errors).length,
  };
}
try {
  for (let retry = 0; retry < 60; retry++) {
    const healthy = await Promise.all(Array.from({ length: count }, (_, i) =>
      fetch(`http://analytics-${i}:8788/health`, { headers: { authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(2000) })
        .then(r => r.ok).catch(() => false)));
    if (healthy.every(Boolean)) break;
    if (retry === 59) throw new Error('Analytics did not become ready');
    await Bun.sleep(500);
  }
  if (process.env.BENCH_VERIFY === 'yes') {
    const saved = await Bun.file('/results/expected.json').json() as Expected[];
    saved.forEach((row, i) => expected[i] = row);
    await drain();
    await Bun.write('/results/restart-verification.json', JSON.stringify({ passed: true, rows: await reconcile() }, null, 2));
  } else {
    for (let i = 0; i < siteCount; i++) {
      for (let n = 0; n < seedSize / siteCount; n += 64) {
        const batch = Array.from({ length: Math.min(64, seedSize / siteCount - n) }, () => receipt(i));
        await queues[shard(sites[i]!.team)]!.enqueue(batch); accepted(i, batch);
      }
    }
    await drain();
    const baseline = await reconcile();
    // Replay stable receipt IDs, then prove they did not inflate persisted totals.
    const duplicate = { ...receipt(0), id: `${sites[0]!.siteId}-event-0` };
    await queues[0]!.enqueue([duplicate, duplicate]); await drain(); await reconcile();
    const stages = [];
    for (const rate of rates) {
      const result = await stage(rate); stages.push(result);
      console.log(JSON.stringify({ processes: count, scenario, rate, accepted: result.acceptedEvents,
        rejected: result.rejected, omitted: result.omitted, queryP95: result.queryMs.p95, drainMs: result.drainMs }));
    }
    await Bun.write('/results/expected.json', JSON.stringify(expected, null, 2));
    await Bun.write('/results/result.json', JSON.stringify({ kind: 'analytics-only', processes: count,
      scenario, seedSize, teams, sites: siteCount, readers, baseline, stages }, null, 2));
  }
} finally {
  await Promise.all(queues.map(q => q.close())); monitors.forEach(m => m.disconnect());
}
