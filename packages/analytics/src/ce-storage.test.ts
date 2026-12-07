import { test, expect, afterEach } from 'bun:test';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnalyticsStore } from './index';
import type { CeTargetSpec } from './ce-storage';
import { targetCeFixture } from '../../../tests/fixtures/ce-snapshot';
import { exportCePackage } from '../../imports/src/ce-package';
import { ceVersion } from '@evumi/imports/ce';
import type { Receipt, FunnelDefinition } from '@evumi/shared';

const dirs: string[] = [], stores: AnalyticsStore[] = [];
afterEach(async () => { for (const s of stores.splice(0)) await s.close(); for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
const spec: CeTargetSpec = { id: 'migration-a', teamId: 'team-a', siteId: 'site-a', source: 'plausible-ce', timezone: 'UTC', sourceSiteId: '1', start: Date.UTC(2024, 0, 1), end: Date.UTC(2024, 0, 3) };
const query = { teamId: spec.teamId, siteId: spec.siteId, timezone: 'UTC', start: Date.UTC(2023, 11, 31), end: spec.end };
const funnel: FunnelDefinition = { steps: [{ name: 'Pricing', kind: 'page', value: '/pricing', match: 'exact' }, { name: 'Purchase', kind: 'event', value: 'Purchase', match: 'exact' }], mode: 'strict', counting: 'sessions', windowMinutes: 0 };
async function setup(change?: (fixture: ReturnType<typeof targetCeFixture>) => void, memoryLimit = '256MB') {
  const root = await mkdtemp(join(tmpdir(), 'evumi-ce-target-')); dirs.push(root);
  const fixture = targetCeFixture(); change?.(fixture);
  const directory = join(root, 'package'), manifest = await exportCePackage({ source: fixture.source, directory, snapshotId: 'target-fixture-v1', siteIds: ['1'], version: ceVersion, frozenSnapshot: true });
  const db = await AnalyticsStore.open(join(root, 'db'), { maxAttached: 1, memoryLimit }); stores.push(db);
  return { db, directory, root, manifest };
}
const receipt = (time: number): Receipt => ({ id: crypto.randomUUID(), sequence: '1', teamId: spec.teamId, siteId: spec.siteId, receivedAt: time, visitorId: 'live', previousVisitorId: 'previous', name: 'pageview', hostname: 'example.com', pathname: '/', props: {}, interactive: true, referrer: '', source: '', utmSource: '', utmMedium: '', utmCampaign: '', utmContent: '', utmTerm: '', browser: '', os: '', device: '', country: '', scrollDepth: null, engagementTime: 0, revenue: null, trackerVersion: 1 });

test('CE staging is invisible; publish atomically includes raw events and completed history, preserves exact values, and reverses only its own rows', async () => {
  const { db, directory, root } = await setup();
  const staged = await db.stageCeImport(spec, directory);
  expect(staged).toMatchObject({ state: 'ready', summary: { events: '6', sessions: '2', uncertain_order_sessions: '1', excludedHistorySources: 1 } });
  expect((await db.overview(query)).pageviews).toBe(0);
  expect((await db.previewCeImport(spec.teamId, spec.siteId, spec.id)).canPublish).toBe(true);
  expect(await db.publishCeImport(spec.teamId, spec.siteId, spec.id)).toMatchObject({ duplicate: false });
  expect(await db.publishCeImport(spec.teamId, spec.siteId, spec.id)).toMatchObject({ duplicate: true });
  expect((await db.stageCeImport(spec, directory)).state).toBe('published');
  const overview = await db.overview(query);
  expect(overview).toMatchObject({ visitors: 11, visits: 12, pageviews: 15 });
  expect((await db.overview({ ...query, includeImported: false })).pageviews).toBe(0);
  const liveWindow = {...query,start:Date.parse('2024-01-01T23:59:00Z'),end:Date.parse('2024-01-02T00:04:00Z')};
  expect((await db.overviewCard(liveWindow)).visitors).toBe(1);
  expect(await db.currentVisitors(liveWindow)).toEqual({currentVisitors:0});
  expect((await db.overview({ ...query, start: spec.start })).visitDuration).toBe(35.5);
  const child = overview.history!.included[0]!.importId;
  await expect(db.revokeImport(spec.teamId, spec.siteId, child)).rejects.toThrow('CE migration');
  const imported = await db.importedReport(spec.teamId, spec.siteId, { dataset: 'imported_visitors', startDate: '2023-12-31', endDate: '2023-12-31', timezone: 'UTC' });
  expect(imported.totals.visitors).toBe('9');
  const catalog = await (db as any).catalog(spec.teamId);
  const rows = await (db as any).rows(`SELECT revenue_amount::VARCHAR amount,interactive_known,order_quality,props FROM ${catalog}.events WHERE name='Purchase'`);
  expect(rows).toHaveLength(2); expect(rows[0]).toMatchObject({ amount: '123456789012345.678', interactive_known: false, order_quality: 'timestamp-only' });
  expect(JSON.parse(rows[0].props)['__proto__']).toBe('preserved');
  const late = await (db as any).rows(`SELECT max(last_at-last_behavior_at) n FROM ${catalog}.sessions`);
  expect(Number(late[0].n)).toBe(120000);
  // Staged ce_records are pruned once published while retries and revoke remain intact.
  const stagedRemaining = await (db as any).rows(`SELECT count(*)::INTEGER n FROM ${catalog}.ce_records WHERE import_id=?`, [spec.id]);
  expect(stagedRemaining[0].n).toBe(0);
  await db.ingest({ id: 'native-after-cutover', teamId: spec.teamId, events: [receipt(spec.end + 1)] });
  await db.close(); stores.splice(stores.indexOf(db), 1);
  const reopened = await AnalyticsStore.open(join(root, 'db')); stores.push(reopened);
  expect((await reopened.overview(query)).pageviews).toBe(15);
  await reopened.revokeCeImport(spec.teamId, spec.siteId, spec.id);
  expect((await reopened.overview({ ...query, end: spec.end + 10000 })).pageviews).toBe(1);
  expect((await reopened.checkImportCoverage(spec.teamId, spec.siteId, { timezone: 'UTC', startDate: '2023-12-31', endDate: '2023-12-31', datasets: ['imported_visitors'] })).canImport).toBe(true);
  await expect(reopened.stageCeImport(spec, directory)).rejects.toThrow('Revoked');
});

test('CE ties are excluded with explicit coverage in all funnel modes and paths; no invented file order, normal reports retain repeats', async () => {
  const { db, directory } = await setup(); await db.stageCeImport(spec, directory); await db.publishCeImport(spec.teamId, spec.siteId, spec.id);
  for (const mode of ['strict', 'sequential', 'flexible'] as const) {
    const result = await db.funnel(query, { ...funnel, mode });
    expect(result.steps.map(s => s.count)).toEqual([1, 1]);
    expect(result.coverage).toEqual({ totalSessions: 2, analyzedSessions: 1, excludedAmbiguousSessions: 1, timestampOnlySessions: 2 });
  }
  const path = await db.explore(query, { direction: 'forward', path: [{ kind: 'page', value: '/pricing' }] });
  expect(path.rows).toEqual([{ kind: 'event', value: 'Purchase', count: 1 }]);
  expect(path.coverage?.excludedAmbiguousSessions).toBe(1);
  expect((await db.funnel({ ...query, includeImported: false }, funnel)).coverage?.totalSessions).toBe(0);
  expect((await db.overview({ ...query, start: spec.start })).pageviews).toBe(3);
});

test('coverage rejects duplicate snapshots, existing raw/aggregate periods and backfill into empty raw days', async () => {
  const { db, directory, root } = await setup(); await db.stageCeImport(spec, directory); await db.publishCeImport(spec.teamId, spec.siteId, spec.id);
  await db.stageCeImport({ ...spec, id: 'repeat-snapshot' }, directory);
  await expect(db.publishCeImport(spec.teamId, spec.siteId, 'repeat-snapshot')).rejects.toThrow('coverage');
  expect(await db.ingest({ id: 'empty-range', teamId: spec.teamId, events: [receipt(spec.start + 1000)] })).toEqual({ duplicate: false, written: 0, skipped: 1 });
  const filename = 'imported_visitors_20240101_20240101.csv', file = join(root, filename); await writeFile(file, 'date,visitors\n2024-01-01,1\n');
  await db.stageImport({ ...spec, id: 'csv-overlap', source: 'plausible-csv' }, [{ path: file, filename }]);
  expect((await db.previewImport(spec.teamId, spec.siteId, 'csv-overlap')).conflicts.some(c => c.reason === 'published_coverage')).toBe(true);
  await expect(db.previewCeImport(spec.teamId, 'other-site', spec.id)).rejects.toMatchObject({ status: 404 });
  await expect(db.previewCeImport('other-team', spec.siteId, spec.id)).rejects.toMatchObject({ status: 404 });
  await expect(db.stageCeImport({ ...spec, timezone: 'Asia/Shanghai' }, directory)).rejects.toThrow('timezone');
});

test('CE interrupted stream retries only identical committed chunks; damaged bytes cannot publish', async () => {
  const { db, directory, manifest } = await setup();
  const file = manifest.files.find(f => f.table === 'events_v2')!, path = join(directory, file.filename), original = await readFile(path, 'utf8');
  await writeFile(path, original.replace('/pricing', '/damaged'));
  await expect(db.stageCeImport(spec, directory)).rejects.toThrow('checksum');
  await expect(db.publishCeImport(spec.teamId, spec.siteId, spec.id)).rejects.toThrow('validation');
  expect((await db.overview(query)).pageviews).toBe(0);
  await writeFile(path, original);
  expect((await db.stageCeImport(spec, directory)).state).toBe('ready');
  expect((await db.publishCeImport(spec.teamId, spec.siteId, spec.id)).state).toBe('published');
});

test('unmatched source sessions, changed counts and unknown history identities fail reconciliation without publishing', async () => {
  for (const change of [
    (f: ReturnType<typeof targetCeFixture>) => { f.rows.events_v2![0]!.session_id = '991'; },
    (f: ReturnType<typeof targetCeFixture>) => { f.rows.sessions_v2![0]!.events = '99'; },
    (f: ReturnType<typeof targetCeFixture>) => { f.rows.imported_visitors![0]!.import_id = '991'; },
  ]) {
    const { db, directory } = await setup(change);
    await expect(db.stageCeImport(spec, directory)).rejects.toThrow();
    expect((await db.overview(query)).pageviews).toBe(0);
    await expect(db.publishCeImport(spec.teamId, spec.siteId, spec.id)).rejects.toThrow('validation');
  }
});

test('CE legacy import_id=0 maps only through completed legacy metadata; unpublished source rows stay excluded', async () => {
  const { db, directory } = await setup(f => {
    f.config.tables.site_imports![0]!.legacy = true;
    for (const [table, rows] of Object.entries(f.rows)) if (table.startsWith('imported_')) for (const row of rows) if (row.import_id === '5') row.import_id = '0';
  });
  await db.stageCeImport(spec, directory); await db.publishCeImport(spec.teamId, spec.siteId, spec.id);
  expect((await db.overview(query)).visitors).toBe(11);
});

test('interrupted staging resumes committed chunks and a publish failure rolls back raw rows, history visibility and coverage together', async () => {
  const { db, directory, manifest } = await setup(f => {
    const original = f.rows.events_v2![0]!;
    f.rows.events_v2!.splice(0, 2, ...Array.from({ length: 130 }, () => ({ ...original })));
    f.rows.sessions_v2![0]!.events = '131'; f.rows.sessions_v2![0]!.pageviews = '130';
  });
  const file = manifest.files.find(f => f.table === 'events_v2')!, path = join(directory, file.filename), original = await readFile(path, 'utf8');
  await writeFile(path, original.slice(0, -20));
  await expect(db.stageCeImport(spec, directory)).rejects.toThrow('truncated');
  await writeFile(path, original);
  expect((await db.stageCeImport(spec, directory)).state).toBe('ready');
  const connection = (db as any).connection, run = connection.run.bind(connection);
  connection.run = async (sql: string, ...args: any[]) => {
    if (sql.startsWith('INSERT INTO') && sql.includes('.source_coverage VALUES')) throw new Error('Injected durable-write failure');
    return run(sql, ...args);
  };
  try { await expect(db.publishCeImport(spec.teamId, spec.siteId, spec.id)).rejects.toThrow('Injected'); }
  finally { connection.run = run; }
  expect((await db.overview(query)).pageviews).toBe(0);
  expect((await db.previewCeImport(spec.teamId, spec.siteId, spec.id))).toMatchObject({ state: 'ready', canPublish: true });
  await db.publishCeImport(spec.teamId, spec.siteId, spec.id);
  expect((await db.overview(query)).pageviews).toBe(143);
});

test('target keeps only mapped site configuration and members; another site guest cannot leak through a shared source team', async () => {
  const { db, directory } = await setup(f => {
    f.config.tables.teams = [{ id: '7', name: 'Selected team' }, { id: '8', name: 'Other team' }];
    f.config.tables.team_memberships = [{ id: '1', team_id: '7', user_id: '10', role: 'owner' }, { id: '2', team_id: '7', user_id: '11', role: 'guest' }, { id: '3', team_id: '7', user_id: '12', role: 'guest' }, { id: '4', team_id: '8', user_id: '13', role: 'owner' }];
    f.config.tables.guest_memberships = [{ id: '1', team_membership_id: '2', site_id: '1' }, { id: '2', team_membership_id: '3', site_id: '2' }];
    f.config.tables.users = [{ id: '10', email: 'owner@fixture.test' }, { id: '11', email: 'selected@fixture.test' }, { id: '12', email: 'other-guest@fixture.test' }, { id: '13', email: 'other-team@fixture.test' }];
  });
  await db.stageCeImport(spec, directory);
  const catalog = await (db as any).catalog(spec.teamId), stored = (await (db as any).rows(`SELECT config FROM ${catalog}.ce_manifests WHERE id=?`, [spec.id]))[0].config;
  expect(stored).toContain('owner@fixture.test'); expect(stored).toContain('selected@fixture.test');
  expect(stored).not.toContain('other-guest@fixture.test'); expect(stored).not.toContain('other-team@fixture.test'); expect(stored).not.toContain('Other team');
});

// A wide normalized event must be decoded once per row. Repeated JSON extraction
// for every destination column previously exhausted the production memory budget.
test('publishes wide CE events within a 64MB budget without losing properties or recounting on retry', async () => {
  const { db, directory } = await setup(f => {
    const first = f.rows.events_v2![0]!;
    const count = 2400;
    f.rows.events_v2!.splice(0, 2, ...Array.from({length: count}, (_, i) => ({
      ...first, 'meta.key': ['payload'], 'meta.value': [`${i}:` + 'x'.repeat(2048)],
    })));
    f.rows.sessions_v2![0]!.events = String(count + 1);
    f.rows.sessions_v2![0]!.pageviews = String(count);
  }, '64MB');
  await db.stageCeImport(spec, directory);
  expect(await db.publishCeImport(spec.teamId, spec.siteId, spec.id)).toMatchObject({ duplicate: false });
  expect(await db.publishCeImport(spec.teamId, spec.siteId, spec.id)).toMatchObject({ duplicate: true });
  const report = await db.overview({...query, start: spec.start});
  expect(report).toMatchObject({pageviews: 2401, visits: 2, events: 2403});
  const catalog = await (db as any).catalog(spec.teamId);
  const properties = await (db as any).rows(`SELECT count(DISTINCT props->>'payload') n FROM ${catalog}.events`);
  expect(Number(properties[0].n)).toBe(2400);
}, 30000);

test('stages wide historical source rows under 96MB and preserves exact dimensions and totals', async () => {
  const count = 2200;
  const { db, directory } = await setup(f => {
    const original = f.rows.imported_sources![0]!;
    f.rows.imported_sources = Array.from({ length: count }, (_, i) => ({
      ...original, source: `source-${i}`, referrer: `https://fixture.test/${i}/` + 'x'.repeat(1000),
      utm_campaign: `campaign-${i}` + 'y'.repeat(1000),
    }));
  }, '96MB');
  await db.stageCeImport(spec, directory);
  await db.publishCeImport(spec.teamId, spec.siteId, spec.id);
  const catalog = await (db as any).catalog(spec.teamId);
  const rows = await (db as any).rows(`SELECT count(*) n,count(DISTINCT source) unique_sources,sum(visitors)::VARCHAR visitors,max(length(referrer)) max_referrer,max(length(utm_campaign)) max_campaign FROM ${catalog}.imported_sources`);
  expect(rows[0]).toMatchObject({ n: String(count), unique_sources: String(count), visitors: String(9 * count), max_referrer: '1026', max_campaign: '1013' });
  expect((await db.stageCeImport(spec, directory)).state).toBe('published');
  expect(await db.publishCeImport(spec.teamId, spec.siteId, spec.id)).toMatchObject({ duplicate: true });
}, 30000);
