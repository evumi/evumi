import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnalyticsStore } from './index';
import { reportFiltersToStats, type GoalDefinition, type Receipt, type ReportFilter } from '@evumi/shared';

const dirs: string[] = [], stores: AnalyticsStore[] = [];
afterEach(async () => { for (const s of stores.splice(0)) await s.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const scope = { teamId: 'parity-team', siteId: 'parity-site', timezone: 'UTC' }, at = Date.UTC(2026, 9, 1);
const goals: GoalDefinition[] = [
  { id: 'signup-page', name: 'Signup page', kind: 'page', value: '/signup' },
  { id: 'signup-event', name: 'Signup', kind: 'event', value: 'Signup' },
];

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'evumi-segment-parity-')); dirs.push(dir);
  const db = await AnalyticsStore.open(dir); stores.push(db);
  const event = (visitor: string, name: string, second: number, extra: Partial<Receipt> = {}): Receipt => ({ id: crypto.randomUUID(), sequence: String(second + 1), receivedAt: at + second * 1000, siteId: scope.siteId, teamId: scope.teamId, visitorId: visitor, previousVisitorId: 'previous-' + visitor, name, hostname: 'parity.test', pathname: '/', referrer: '', source: '', props: {}, interactive: true, scrollDepth: null, engagementTime: 0, trackerVersion: 1, utmSource: '', utmMedium: '', utmCampaign: '', utmContent: '', utmTerm: '', browser: 'Chrome', os: 'Windows', device: 'Desktop', country: 'US', revenue: null, ...extra });
  // Region text as ingest stores it: the MMDB/edge name, or the code when only the code is known.
  const visitors: Array<[string, Partial<Receipt>]> = [
    ['named-ca', { region: 'California', regionCode: 'US-CA', pathname: '/signup', props: { plan: 'pro' } }],
    ['coded-ca', { region: 'US-CA', regionCode: 'US-CA', props: { plan: 'free' } }],
    ['named-tx', { region: 'Texas', regionCode: 'US-TX' }],
    ['coded-tx', { region: 'US-TX', regionCode: 'US-TX', props: { plan: 'enterprise' } }],
    ['no-region', { region: '', props: { plan: 'pro' } }],
    ['name-only', { country: 'DE', region: 'Bavaria' }],
  ];
  const events = visitors.flatMap(([visitor, extra], i) => [event(visitor, 'pageview', i * 10, extra)]);
  events.push(event('named-tx', 'Signup', 21, { region: 'Texas', regionCode: 'US-TX' }));
  await db.ingest({ id: 'parity-fixture', teamId: scope.teamId, events });
  return db;
}

const dashboard = async (db: AnalyticsStore, filters: ReportFilter[]) =>
  (await db.overviewTotals({ ...scope, start: at, end: at + 86400000, filters, goalDefinitions: goals, includeImported: false })).visitors;
const stats = async (db: AnalyticsStore, filters: ReportFilter[]) =>
  (await db.statsQuery(scope, { site_id: 'parity.test', metrics: ['visitors'], date_range: ['2026-10-01', '2026-10-01'], filters: reportFiltersToStats(filters, goals) }, goals)).results[0]!.metrics[0];

test('a saved segment counts the same visitors on the dashboard and through Stats v2', async () => {
  const db = await fixture();
  const region = (operator: ReportFilter['operator'], ...values: string[]): ReportFilter[] => [{ dimension: 'region', operator, values }];
  const plan = (operator: ReportFilter['operator'], ...values: string[]): ReportFilter[] => [{ dimension: 'prop:plan', operator, values }];
  const cases: Array<[ReportFilter[], number]> = [
    [region('is', 'California'), 1],
    [region('is', 'US-CA'), 1],
    [region('is', 'US-TX', 'Texas'), 2],
    [region('is', 'Bavaria', 'US-CA'), 2],
    [region('is', ''), 1],
    [region('is_not', 'California'), 5],
    [region('is_not', 'US-TX'), 5],
    [region('contains', 'US'), 2],
    [region('contains', 'a'), 3],
    [region('does_not_contain', 'US'), 4],
    [plan('is', 'pro'), 2],
    [plan('is_not', 'pro'), 2],
    [plan('does_not_contain', 'pro'), 2],
    [plan('does_not_contain', 'e'), 2],
    [plan('does_not_contain', 'i'), 3],
    [plan('is_set'), 4],
    [plan('is_not_set'), 2],
    [[{ dimension: 'goal', operator: 'is', values: ['signup-event'] }], 1],
    [[{ dimension: 'goal', operator: 'is', values: ['signup-page', 'signup-event'] }], 2],
    [[...region('is', 'US-TX', 'Texas'), ...plan('is_not', 'free')], 1],
  ];
  for (const [filters, visitors] of cases) {
    const label = JSON.stringify(filters);
    expect({ label, visitors: await dashboard(db, filters) }).toEqual({ label, visitors });
    expect({ label, visitors: await stats(db, filters) }).toEqual({ label, visitors });
  }
});
