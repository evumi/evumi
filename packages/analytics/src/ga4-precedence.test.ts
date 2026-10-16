import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AnalyticsStore } from './index';
import type { Receipt, ReportRequest } from '@evumi/shared';

const dirs: string[] = [], stores: AnalyticsStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const q: ReportRequest = { teamId: 'team', siteId: 'site', timezone: 'Asia/Shanghai', start: Date.parse('2024-01-01T00:00:00+08:00'), end: Date.parse('2024-01-02T00:00:00+08:00') };
const policy = { nativePolicy: 'preserve-sequences' as const };
const goal = { id: 'signup', kind: 'event' as const, name: 'Signup', value: 'Signup' };
const funnel = { mode: 'sequential', counting: 'sessions', windowMinutes: 0, steps: [{ name: 'Visit', kind: 'page', value: '/b', match: 'exact' }, { name: 'Signup', kind: 'event', value: 'Signup', match: 'exact' }] };
async function fixture(source = 'ga4:properties/123', files: Record<string, string> = {
  visitors: 'date,visitors,visits,pageviews,bounces,visit_duration\n2024-01-01,10,12,20,3,180\n',
  pages: 'date,page,visitors,pageviews\n2024-01-01,/b,10,20\n',
  custom_events: 'date,name,visitors,events\n2024-01-01,Signup,4,6\n',
}) {
  const dir = mkdtempSync(join(tmpdir(), 'evumi-precedence-')); dirs.push(dir);
  const store = await AnalyticsStore.open(join(dir, 'db')); stores.push(store);
  const event = (id: string, time: number, name = 'pageview', siteId = q.siteId): Receipt => ({ id, sequence: String(time), receivedAt: time, name, siteId, teamId: q.teamId, visitorId: 'visitor', previousVisitorId: 'previous', hostname: 'example.com', pathname: '/b', props: {}, interactive: true, referrer: '', source: '', utmSource: '', utmMedium: '', utmCampaign: '', utmContent: '', utmTerm: '', browser: 'Chrome', os: 'macOS', device: 'Desktop', country: 'US', scrollDepth: null, engagementTime: 0, revenue: null, trackerVersion: 1 });
  await store.ingest({ id: 'raw', teamId: q.teamId, events: [event('a', q.start), event('b', q.start + 1000, 'Signup'), event('boundary', q.end), event('private', q.start, 'pageview', 'other')] });
  const sources = Object.entries(files).map(([table, content]) => {
    const filename = `imported_${table}_20240101_20240101.csv`, path = join(dir, filename);
    writeFileSync(path, content); return { filename, path };
  });
  await store.stageImport({ id: 'ga4', ...q, source }, sources);
  return { store, dir };
}

test('GA4 precedence removes aggregate overlap but preserves raw journeys, site isolation, and boundary events', async () => {
  const { store: s } = await fixture();
  expect((await s.previewImport(q.teamId, q.siteId, 'ga4')).canPublish).toBe(false);
  await expect(s.publishImport(q.teamId, q.siteId, 'ga4')).rejects.toThrow('native_event_coverage');
  await expect(s.publishImport(q.teamId, 'other', 'ga4', policy)).rejects.toThrow('not found');
  expect((await s.previewImport(q.teamId, q.siteId, 'ga4', policy)).canPublish).toBe(true);
  await s.publishImport(q.teamId, q.siteId, 'ga4', policy);
  expect((await s.previewImport(q.teamId, q.siteId, 'ga4')).nativePolicy).toBe('preserve-sequences');
  expect(await s.overview(q)).toMatchObject({ visitors: 10, visits: 12, pageviews: 20 });
  // Yesterday defaults to hours in the UI; the imported day must not disappear.
  const hourly = await s.overview({ ...q, interval: 'hour' });
  expect(hourly).toMatchObject({ visitors: 10, pageviews: 20, seriesInterval: 'day' });
  expect(hourly.series).toHaveLength(1);
  expect(hourly.series[0]).toMatchObject({ date: '2024-01-01', visitors: 10 });
  expect((await s.breakdown({ ...q, interval: 'hour' }, 'page', 9)).rows[0]).toMatchObject({ name: '/b', visitors: 10 });
  expect((await s.goals({ ...q, interval: 'hour' }, [goal]))[0]).toMatchObject({ visitors: 4, rate: 40 });
  expect(await s.overview({ ...q, interval: 'hour', includeImported: false })).toMatchObject({ visitors: 1, pageviews: 1 });
  expect((await s.overview({ ...q, includeImported: false })).pageviews).toBe(1);
  expect((await s.overview({ ...q, end: q.end + 86400000 })).pageviews).toBe(21);
  expect((await s.overview({ ...q, siteId: 'other' })).pageviews).toBe(1);
  expect((await s.overview({ ...q, teamId: 'other' })).pageviews).toBe(0);
  expect((await s.breakdown(q, 'page', 9)).rows[0]).toMatchObject({ name: '/b', visitors: 10, pageviews: 20 });
  expect((await s.goals(q, [goal]))[0]).toMatchObject({ visitors: 4, events: 6, rate: 40 });
  expect((await s.overview({ ...q, filters: [{ dimension: 'page', operator: 'is', values: ['/b'] }] })).pageviews).toBe(20);
  const unsupported = await s.overview({ ...q, filters: [{ dimension: 'prop:plan', operator: 'is', values: ['pro'] }] });
  expect(unsupported.pageviews).toBe(0); expect(unsupported.history?.excluded[0]?.reason).toBe('unsupported_filters');
  expect((await s.funnel(q, funnel)).steps.map(step => step.count)).toEqual([1, 1]);
  const sessions = await s.details(q, { kind: 'sessions' });
  expect(sessions.total).toBe(1);
  expect((await s.details(q, { kind: 'realtime' })).total).toBe(2);
  const query = { site_id: 'example.com', date_range: ['2024-01-01', '2024-01-01'], metrics: ['visitors', 'visits', 'pageviews'], include: { imports: true } };
  expect((await s.statsQuery(q, query)).results[0]?.metrics).toEqual([10, 12, 20]);
  expect((await s.statsQuery(q, { ...query, include: { imports: false } })).results[0]?.metrics).toEqual([1, 1, 1]);
  expect((await s.statsQuery(q, { ...query, dimensions: ['event:page'] })).results[0]?.metrics).toEqual([10, null, 20]);
  const v1: any = await s.statsV1(q, 'aggregate', { site_id: 'example.com', period: 'day', date: '2024-01-01', metrics: 'visitors,pageviews', with_imported: 'true' });
  expect(v1.results).toMatchObject({ visitors: { value: 10 }, pageviews: { value: 20 } });
});

test('precedence survives reopening and repeat publication; revoke restores native aggregates', async () => {
  const { store, dir } = await fixture();
  await store.publishImport(q.teamId, q.siteId, 'ga4', policy);
  await store.close(); stores.splice(stores.indexOf(store), 1);
  const reopened = await AnalyticsStore.open(join(dir, 'db')); stores.push(reopened);
  expect((await reopened.publishImport(q.teamId, q.siteId, 'ga4', policy)).duplicate).toBe(true);
  expect((await reopened.overview(q)).pageviews).toBe(20);
  expect((await reopened.funnel(q, funnel)).steps.map(s => s.count)).toEqual([1, 1]);
  await reopened.revokeImport(q.teamId, q.siteId, 'ga4');
  expect((await reopened.overview(q)).pageviews).toBe(1);
  expect((await reopened.goals(q, [goal]))[0]?.events).toBe(1);
});

test('precedence cannot bypass source identity, incomplete overview, or published source conflicts', async () => {
  const csv = await fixture('plausible-csv');
  await expect(csv.store.publishImport(q.teamId, q.siteId, 'ga4', policy)).rejects.toThrow('GA4 source');
  const incomplete = await fixture('ga4:properties/123', { pages: 'date,page,visitors,pageviews\n2024-01-01,/b,10,20\n' });
  await expect(incomplete.store.publishImport(q.teamId, q.siteId, 'ga4', policy)).rejects.toThrow('overview coverage');
  const { store, dir } = await fixture();
  await store.publishImport(q.teamId, q.siteId, 'ga4', policy);
  const filename = 'imported_visitors_20240101_20240101.csv', path = join(dir, 'second.csv');
  writeFileSync(path, 'date,visitors\n2024-01-01,11\n');
  await store.stageImport({ id: 'second', ...q, source: 'ga4:properties/456' }, [{ filename, path }]);
  await expect(store.publishImport(q.teamId, q.siteId, 'second', policy)).rejects.toThrow('published_coverage');
  expect((await store.overview(q)).pageviews).toBe(20);
});
