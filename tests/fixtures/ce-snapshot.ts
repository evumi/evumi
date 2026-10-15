import { schemas } from '../../packages/imports/src/schema';
import { ceColumns, canonical, sha, type CeConfig, type CeTable, type CePartition } from '../../packages/imports/src/ce-schema';
import type { CeSource } from '../../packages/imports/src/ce-source';

/** Synthetic CE data; includes legitimate repeats, a whole midnight session and prior GA history. */
export function targetCeFixture() {
  const tables: CeTable[] = Object.entries(ceColumns).map(([name, fields]) => ({
    name, engine: name === 'sessions_v2' ? 'VersionedCollapsingMergeTree' : 'MergeTree', engineFull: name === 'sessions_v2' ? 'VersionedCollapsingMergeTree(sign, events)' : 'MergeTree', sortingKey: name === 'sessions_v2' ? 'site_id,toDate(start),user_id,session_id' : 'site_id', partitionKey: name === 'sessions_v2' ? 'toYYYYMM(start)' : '',
    columns: fields.map(key => {
      const kind = (schemas as Record<string, Record<string, string>>)[name]?.[key];
      const type = key.endsWith('.key') || key.endsWith('.value') ? 'Array(String)' : key === 'sign' ? 'Int8' : ['site_id', 'user_id', 'session_id', 'import_id'].includes(key) ? 'UInt64' : key === 'date' ? 'Date' : ['timestamp', 'start'].includes(key) ? 'DateTime' : key.startsWith('revenue_') && key.endsWith('_amount') ? 'Nullable(Decimal64(3))' : name === 'sessions_v2' && ['events', 'pageviews'].includes(key) ? 'Int32' : !name.startsWith('imported') && ['scroll_depth', 'is_bounce'].includes(key) ? 'UInt8' : ['duration', 'engagement_time', 'city_geoname_id'].includes(key) ? 'UInt32' : kind === 'u32' ? 'UInt32' : kind === 'u64' || (name === 'imported_pages' && ['exits', 'time_on_page', 'active_visitors', 'scroll_depth', 'pageleave_visitors'].includes(key)) ? 'UInt64' : 'String';
      return { name: key, type };
    }),
  }));
  const record = (table: string, overrides: Record<string, unknown>) => Object.assign(Object.fromEntries(tables.find(t => t.name === table)!.columns.map(c => [c.name, c.type === 'Array(String)' ? [] : c.type.startsWith('Nullable') ? null : c.type.includes('Int') ? '0' : ''])), overrides);
  const event = (session: string, user: string, time: string, name = 'pageview') => record('events_v2', { site_id: '1', session_id: session, user_id: user, timestamp: time, name, pathname: '/pricing', hostname: 'fixture.test', country_code: 'US', browser: 'Firefox', browser_version: '129', operating_system: 'Linux', referrer_source: 'Google', acquisition_channel: 'Organic Search', 'meta.key': ['plan', '__proto__'], 'meta.value': ['pro', 'preserved'], revenue_source_amount: name === 'Purchase' ? '123456789012345.678' : null, revenue_source_currency: 'USD', revenue_reporting_amount: name === 'Purchase' ? '123456789012345.678' : null, revenue_reporting_currency: 'USD' });
  const session = (id: string, user: string, start: string, end: string, duration: string, events: string, pageviews: string) => record('sessions_v2', { site_id: '1', session_id: id, user_id: user, start, timestamp: end, duration, events, pageviews, is_bounce: '0', sign: '1', entry_page: '/pricing', exit_page: '/pricing', referrer_source: 'Google' });
  const a = event('9007199254740993', '18446744073709551615', '2024-01-01 23:59:59');
  const rows: Record<string, Record<string, unknown>[]> = {
    events_v2: [a, { ...a }, event(String(a.session_id), String(a.user_id), '2024-01-02 00:01:00', 'Purchase'), event(String(a.session_id), String(a.user_id), '2024-01-02 00:03:00', 'engagement'), event('33', '44', '2024-01-02 02:00:00'), event('33', '44', '2024-01-02 02:00:10', 'Purchase')],
    sessions_v2: [session(String(a.session_id), String(a.user_id), String(a.timestamp), '2024-01-02 00:01:00', '61', '3', '2'), session('33', '44', '2024-01-02 02:00:00', '2024-01-02 02:00:10', '10', '2', '1')],
  };
  for (const table of Object.keys(schemas)) rows[table] = [record(table, { site_id: '1', import_id: '5', date: '2023-12-31', visitors: '9', ...Object.fromEntries(Object.keys(schemas[table as keyof typeof schemas]).filter(k => ['visits', 'pageviews', 'visit_duration', 'entrances', 'exits', 'events'].includes(k)).map(k => [k, k === 'visits' ? '10' : k === 'pageviews' ? '12' : '3'])) })];
  rows.imported_visitors!.push({ ...rows.imported_visitors![0], import_id: '6', visitors: '200' });
  const config: CeConfig = { tables: { sites: [{ id: '1', team_id: '7', domain: 'fixture.test', timezone: 'UTC' }], site_imports: [{ id: '5', site_id: '1', source: 'google_analytics', status: 'completed', start_date: '2023-12-31', end_date: '2023-12-31' }, { id: '6', site_id: '1', source: 'csv', status: 'failed', start_date: '2023-12-31', end_date: '2023-12-31' }] }, missingTables: [], missingColumns: {}, rotationRequired: ['Google: reauthorize'] };
  const byPartition = (t: string, p: CePartition) => rows[t]!.filter(r => String(r[t === 'events_v2' ? 'timestamp' : t === 'sessions_v2' ? 'start' : 'date']).slice(0, 10) === p.day).sort((a, b) => t === 'sessions_v2' ? BigInt(a.user_id as string) < BigInt(b.user_id as string) ? -1 : BigInt(a.user_id as string) > BigInt(b.user_id as string) ? 1 : BigInt(a.session_id as string) < BigInt(b.session_id as string) ? -1 : 1 : 0);
  const source: CeSource = { inspect: async () => ({ tables, fingerprint: sha(canonical(rows)) }), config: async () => config, partitions: async () => Object.entries(rows).flatMap(([table, list]) => [...new Set(list.map(r => String(r[table === 'events_v2' ? 'timestamp' : table === 'sessions_v2' ? 'start' : 'date']).slice(0, 10)))].map(day => { const p = { table, siteId: '1', day, rows: 0 }; p.rows = byPartition(table, p).length; return p; })), rows: async function* (t, p) { yield Buffer.from(byPartition(t.name, p).map(canonical).join('\n') + '\n'); }, close: async () => {} };
  return { rows, config, source, tables };
}
