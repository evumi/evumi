import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { AnalyticsStore } from './index';
import type { ImportSpec } from '@evumi/imports';
import type { Receipt, ReportRequest } from '@evumi/shared';

const dirs: string[] = [], stores: AnalyticsStore[] = [];
afterEach(async () => { for (const db of stores.splice(0)) await db.close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const spec: ImportSpec = { id: 'umami-a', teamId: 'team-a', siteId: 'site-a', source: 'umami', timezone: 'UTC' };
const columns = ['website_id', 'session_id', 'visit_id', 'hostname', 'browser', 'os', 'device', 'country', 'region', 'city', 'url_path', 'url_query', 'referrer_path', 'referrer_domain', 'event_type', 'event_name', 'created_at'];
const row = (session: string, visit: string, created_at: string, url_path: string, extra: Record<string, string | number> = {}) =>
  ({ website_id: 'w1', session_id: session, visit_id: visit, hostname: 'example.com', browser: 'chrome', os: 'Mac OS', device: 'desktop', country: 'US', region: 'US-CA', city: 'San Francisco', event_type: 1, url_path, created_at, ...extra });
const csv = (rows: Record<string, string | number>[]) => [columns.join(','), ...rows.map(r => columns.map(c => r[c] ?? '').join(','))].join('\n') + '\n';
const history = [
  row('s1', 'v1', '2024-01-01 10:00:00', '/', { referrer_domain: 'news.ycombinator.com', referrer_path: '/item' }),
  row('s1', 'v1', '2024-01-01 10:02:00', '/pricing'),
  row('s1', 'v1', '2024-01-01 10:03:00', '/pricing', { event_type: 2, event_name: 'Signup' }),
  row('s2', 'v2', '2024-01-01 12:00:00', '/', { browser: 'ios', os: 'iOS', device: 'mobile', country: 'DE', region: 'DE-BE', city: 'Berlin' }),
  row('s1', 'v3', '2024-01-02 09:00:00', '/'),
  row('s3', 'v4', '2024-01-03 09:00:00', '/late'),
];
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'evumi-umami-db-')); dirs.push(dir);
  const db = await AnalyticsStore.open(join(dir, 'db'), { maxAttached: 1 }); stores.push(db);
  const source = (rows = history, name = 'umami.csv.gz') => { const path = join(dir, crypto.randomUUID()); writeFileSync(path, name.endsWith('.gz') ? gzipSync(csv(rows)) : csv(rows)); return { path, filename: name }; };
  return { db, dir, source };
}
const native = (time: number): Receipt => ({ id: crypto.randomUUID(), sequence: String(time), teamId: spec.teamId, siteId: spec.siteId, receivedAt: time, visitorId: 'n', previousVisitorId: 'p', name: 'pageview', hostname: 'example.com', pathname: '/native', props: {}, interactive: true, referrer: '', source: '', utmSource: '', utmMedium: '', utmCampaign: '', utmContent: '', utmTerm: '', browser: 'Chrome', os: 'macOS', device: 'Desktop', country: 'US', scrollDepth: null, engagementTime: 0, revenue: null } as unknown as Receipt);
const scope: ReportRequest = { teamId: spec.teamId, siteId: spec.siteId, timezone: 'UTC', start: Date.UTC(2024, 0, 1), end: Date.UTC(2024, 0, 4) };
const report = (dataset: string, extra: Record<string, unknown> = {}) => ({ dataset, startDate: '2024-01-01', endDate: '2024-01-03', timezone: 'UTC', ...extra }) as Parameters<AnalyticsStore['importedReport']>[2];

test('an Umami export is staged out of sight, previewed, published into reports and revoked without touching collected events', async () => {
  const { db, dir, source } = await setup();
  const staged = await db.stageImport(spec, [source()], { umami: { hostnames: ['example.com'] } });
  expect(staged.state).toBe('ready');
  expect(staged.summary.files).toHaveLength(10);
  expect(staged.summary.details).toMatchObject({ format: 'umami-events', websiteId: 'w1', visitKey: 'visit_id', range: { startDate: '2024-01-01', endDate: '2024-01-03' }, rows: { read: 6, pageviews: 5, events: 1 } });
  // Work files live on the analytics volume only while the upload is being reduced.
  expect(readdirSync(join(dir, 'db', 'import-work'))).toEqual([]);
  expect((await db.importedReport(spec.teamId, spec.siteId, report('imported_visitors'))).totals.matched_rows).toBe('0');
  expect((await db.overview({ ...scope, includeImported: true })).pageviews).toBe(0);
  const preview = await db.previewImport(spec.teamId, spec.siteId, spec.id);
  expect(preview).toMatchObject({ canPublish: true, source: 'umami', conflicts: [] });
  expect(preview.summary.details.rows.pageviews).toBe(5);
  expect((await db.publishImport(spec.teamId, spec.siteId, spec.id)).duplicate).toBe(false);
  // A redelivered job after validation leaves the published import as it is.
  expect((await db.stageImport(spec, [source()], { umami: { hostnames: ['example.com'] } })).state).toBe('published');
  expect((await db.importedReport(spec.teamId, spec.siteId, report('imported_visitors'))).totals).toMatchObject({ visitors: '4', visits: '4', pageviews: '5', bounces: '3', visit_duration: '180' });
  const sources = await db.importedReport(spec.teamId, spec.siteId, report('imported_sources', { groupBy: ['source'] }));
  expect(sources.rows.map(r => [r.source, r.visits])).toEqual([['', '3'], ['news.ycombinator.com', '1']]);
  const merged = await db.overview({ ...scope, includeImported: true });
  expect(merged).toMatchObject({ visitors: 4, visits: 4, pageviews: 5 });
  expect((await db.overview({ ...scope, includeImported: false })).pageviews).toBe(0);
  // The same export again is recognized as the already published package.
  await db.stageImport({ ...spec, id: 'umami-b' }, [source()], { umami: { hostnames: ['example.com'] } });
  expect((await db.previewImport(spec.teamId, spec.siteId, 'umami-b')).conflicts.map(c => c.reason)).toContain('duplicate_package');
  await db.ingest({ id: 'native', teamId: spec.teamId, events: [native(Date.UTC(2024, 0, 10, 12))] });
  await db.revokeImport(spec.teamId, spec.siteId, spec.id);
  expect((await db.importedReport(spec.teamId, spec.siteId, report('imported_visitors'))).coverage).toHaveLength(0);
  expect((await db.overview({ ...scope, start: Date.UTC(2024, 0, 10), end: Date.UTC(2024, 0, 11), includeImported: true })).pageviews).toBe(1);
  await expect(db.stageImport(spec, [source()])).rejects.toThrow('Revoked');
});

test('the import ends the day before collected data begins, so it always fits beside native events', async () => {
  const { db, source } = await setup();
  await db.ingest({ id: 'native', teamId: spec.teamId, events: [native(Date.UTC(2024, 0, 2, 20))] });
  const staged = await db.stageImport(spec, [source()]);
  expect(staged.summary.details.range).toMatchObject({ startDate: '2024-01-01', endDate: '2024-01-01', collectedFrom: '2024-01-02' });
  expect(staged.summary.details.rows.skipped.collectedData).toBe(2);
  expect(staged.summary.files.every((f: { endDate: string }) => f.endDate === '2024-01-01')).toBe(true);
  expect((await db.previewImport(spec.teamId, spec.siteId, spec.id)).canPublish).toBe(true);
  await db.publishImport(spec.teamId, spec.siteId, spec.id);
  const merged = await db.overview({ ...scope, includeImported: true });
  expect(merged.pageviews).toBe(4);
  // Another team's events do not move this site's boundary.
  const other = { ...spec, id: 'umami-other', teamId: 'team-b', siteId: 'site-b' };
  expect((await db.stageImport(other, [source()])).summary.details.range.endDate).toBe('2024-01-03');
});

test('a failed or interrupted staging run restarts cleanly, and a bad export fails with its reason', async () => {
  const { db, source } = await setup();
  await expect(db.stageImport(spec, [source([{ ...history[0]!, website_id: 'w1' }, { ...history[1]!, website_id: 'w2' }])])).rejects.toThrow('more than one website');
  expect((await db.listImports(spec.teamId, spec.siteId))[0]).toMatchObject({ state: 'failed', error: 'Umami export contains more than one website; export and import one website at a time' });
  // Retrying the failed run with a usable file stages it from the start.
  expect((await db.stageImport(spec, [source()])).state).toBe('ready');
  // A retry may read a different amount of data (new range, fixed file): nothing staged before is kept.
  const partial = await db.stageImport({ ...spec, id: 'umami-range' }, [source()], { umami: { endDate: '2024-01-01' } });
  expect(partial.summary.rows).toBeGreaterThan(0);
  const connection = (db as unknown as { connection: { run(sql: string): Promise<unknown> } }).connection;
  await (db as unknown as { serial<T>(op: () => Promise<T>, mode: string, team?: string): Promise<T> }).serial(async () => {
    const alias = [...(db as unknown as { attached: Map<string, string> }).attached.keys()][0]!;
    await connection.run(`UPDATE ${alias}.import_manifests SET state='staging',summary=NULL,sha256=NULL WHERE id='umami-range'`);
  }, 'write', spec.teamId);
  const again = await db.stageImport({ ...spec, id: 'umami-range' }, [source()], { umami: { endDate: '2024-01-02' } });
  expect(again.state).toBe('ready');
  expect(again.summary.details.range.endDate).toBe('2024-01-02');
  expect((await db.previewImport(spec.teamId, spec.siteId, 'umami-range')).canPublish).toBe(true);
  await db.publishImport(spec.teamId, spec.siteId, 'umami-range');
  expect((await db.importedReport(spec.teamId, spec.siteId, report('imported_visitors'))).totals).toMatchObject({ visits: '3', pageviews: '4' });
});
