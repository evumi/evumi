import { test, expect, afterEach } from 'bun:test';
import { mkdtemp, readFile, writeFile, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ceTables, ceVersion, ceFilename, canonical, sha, validateTable, ceReceiptId, validateCeRow, type CeTable, type CeConfig, type CePartition } from './ce-schema';
import { exportCePackage, verifyCePackage, inspectCeRows, validCeManifest, validConfig } from './ce-package';
import { ClickHouseReader, ceProjection, type CeSource } from './ce-source';

const dirs: string[] = [];
afterEach(async () => { for (const path of dirs.splice(0)) await rm(path, { recursive: true, force: true }); });
async function directory() { const path = await mkdtemp(join(tmpdir(), 'evumi-ce-')); dirs.push(path); return path; }
export function ceFixture() {
  const columns = (names: string[], integers: string[], dates: string[]) => names.map(name => ({ name, type: integers.includes(name) ? name === 'sign' ? 'Int8' : ['events', 'pageviews'].includes(name) ? 'Int32' : 'UInt64' : dates.includes(name) ? 'DateTime' : name.endsWith('.key') || name.endsWith('.value') ? 'Array(String)' : 'String' }));
  const eventCols = columns(['site_id', 'user_id', 'session_id', 'timestamp', 'name', 'pathname', 'meta.key', 'meta.value', 'revenue_source_amount'], ['site_id', 'user_id', 'session_id'], ['timestamp']);
  eventCols.at(-1)!.type = 'Nullable(Decimal(18, 3))';
  const sessionCols = columns(['site_id', 'user_id', 'session_id', 'start', 'timestamp', 'sign', 'events', 'pageviews', 'duration', 'is_bounce', 'entry_page', 'exit_page'], ['site_id', 'user_id', 'session_id', 'sign', 'events', 'pageviews', 'duration', 'is_bounce'], ['timestamp', 'start']);
  sessionCols.find(c => c.name === 'duration')!.type = 'UInt32';
  sessionCols.find(c => c.name === 'is_bounce')!.type = 'UInt8';
  const tables: CeTable[] = ceTables.map(name => ({ name, engine: name === 'sessions_v2' ? 'VersionedCollapsingMergeTree' : 'MergeTree', engineFull: name === 'sessions_v2' ? 'VersionedCollapsingMergeTree(sign, events)' : 'MergeTree', sortingKey: name === 'sessions_v2' ? 'site_id, toDate(start), user_id, session_id' : 'site_id', partitionKey: name === 'sessions_v2' ? 'toYYYYMM(start)' : '', columns: name === 'events_v2' ? eventCols : name === 'sessions_v2' ? sessionCols : [{ name: 'site_id', type: 'UInt64' }, { name: 'import_id', type: 'UInt64' }, { name: 'date', type: 'Date' }] }));
  const config: CeConfig = { tables: { sites: [{ id: '1', team_id: '7', domain: 'fixture.test', timezone: 'Asia/Shanghai' }] }, missingTables: [], missingColumns: {}, rotationRequired: ['Google: reauthorize'] };
  const event = { site_id: '1', user_id: '18446744073709551615', session_id: '9007199254740993', timestamp: '2024-01-01 23:59:59', name: 'pageview', pathname: '/中文', 'meta.key': ['plan'], 'meta.value': ['pro'], revenue_source_amount: '123456789012345.678' };
  const session = { site_id: '1', user_id: event.user_id, session_id: event.session_id, start: '2024-01-01 23:59:59', timestamp: '2024-01-02 00:02:00', sign: '1', events: '2', pageviews: '2', duration: '121', is_bounce: '0', entry_page: '/', exit_page: '/中文' };
  const rows: Record<string, unknown[]> = { events_v2: [event, { ...event }], sessions_v2: [session], imported_visitors: [{ site_id: '1', import_id: '8', date: '2023-12-31' }] };
  const partitions: CePartition[] = Object.entries(rows).map(([table, rows]) => ({ table, siteId: '1', day: table.startsWith('imported') ? '2023-12-31' : '2024-01-01', rows: rows.length }));
  const calls: Record<string, number> = {};
  const source: CeSource = { inspect: async () => ({ tables, fingerprint: sha('frozen-source') }), config: async () => config, partitions: async () => partitions, rows: async function* (t) { calls[t.name] = (calls[t.name] ?? 0) + 1; yield Buffer.from(rows[t.name]!.map(canonical).join('\n') + '\n'); }, close: async () => {} };
  return { source, tables, partitions, rows, event, session, config, calls };
}
const exportOptions = (source: CeSource, path: string) => ({ source, directory: path, snapshotId: 'fixture-20241001', siteIds: ['1'], frozenSnapshot: true, version: ceVersion });

test('CE export keeps repeated events, 64-bit identities, exact decimals and whole cross-midnight sessions', async () => {
  const f = ceFixture(), dir = await directory();
  const manifest = await exportCePackage(exportOptions(f.source, dir)), verified = await verifyCePackage(dir);
  expect(verified.rows).toBe(4); expect(verified.manifest).toEqual(manifest);
  expect(manifest.semantics.eventOrder).toBe('timestamp-only');
  const events = manifest.files.find(f => f.table === 'events_v2')!;
  const parsed = (await readFile(join(dir, events.filename), 'utf8')).trim().split('\n').map(JSON.parse as any);
  expect(parsed[0]).toEqual(f.event); expect(parsed[1]).toEqual(f.event);
  expect(ceReceiptId(manifest.snapshotId, events, 0)).not.toBe(ceReceiptId(manifest.snapshotId, events, 1));
  expect(ceReceiptId(manifest.snapshotId, events, 0)).toBe(ceReceiptId(manifest.snapshotId, events, 0));
  expect(await readFile(join(dir, manifest.files.find(f => f.table === 'sessions_v2')!.filename), 'utf8')).toContain('2024-01-02 00:02:00');
  expect((await readdir(dir)).some(n => n.endsWith('.partial') || n.includes('lock'))).toBe(false);
});

test('interrupted partition restarts without duplicating committed files; changed source and corrupted files refuse resume', async () => {
  const f = ceFixture(), dir = await directory(), original = f.source.rows;
  let fail = true;
  f.source.rows = async function* (t, p) { if (t.name === 'sessions_v2' && fail) { yield Buffer.from('{"site_id":'); throw new Error('interrupted'); } yield* original(t, p); };
  await expect(exportCePackage(exportOptions(f.source, dir))).rejects.toThrow('interrupted');
  expect(JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')).files).toHaveLength(1);
  fail = false;
  await exportCePackage(exportOptions(f.source, dir));
  expect(f.calls.events_v2).toBe(1); expect((await verifyCePackage(dir)).rows).toBe(4);
  f.source.inspect = async () => ({ tables: f.tables, fingerprint: sha('changed-same-row-count') });
  await expect(exportCePackage(exportOptions(f.source, dir))).rejects.toThrow('snapshot changed');
  f.source.inspect = async () => ({ tables: f.tables, fingerprint: sha('frozen-source') });
  const eventPath = join(dir, ceFilename(f.partitions[0]!));
  const data = await readFile(eventPath, 'utf8'); await writeFile(eventPath, data.replaceAll('/中文', '/变更'));
  await expect(exportCePackage(exportOptions(f.source, dir))).rejects.toThrow('checksum');
  await expect(verifyCePackage(dir)).rejects.toThrow('checksum');
});

test('source/config changes during export keep the package incomplete, and frozen acknowledgement is mandatory', async () => {
  const f = ceFixture(), dir = await directory(); let calls = 0;
  f.source.config = async () => { calls++; return calls === 1 ? f.config : { ...f.config, rotationRequired: ['changed'] }; };
  await expect(exportCePackage(exportOptions(f.source, dir))).rejects.toThrow('source changed');
  await expect(verifyCePackage(dir)).rejects.toThrow('not complete');
  await expect(exportCePackage({ ...exportOptions(f.source, await directory()), frozenSnapshot: false })).rejects.toThrow('frozen');
});

test('CE parser rejects incomplete streams, precision loss, another site, impossible dates, negative and duplicate effective sessions', async () => {
  const f = ceFixture(), table = f.tables.find(t => t.name === 'events_v2')!, partition = { ...f.partitions[0]!, rows: 1 };
  const input = async function* (text: string) { for (const byte of Buffer.from(text)) yield Buffer.from([byte]); };
  expect((await inspectCeRows(table, partition, input(canonical(f.event) + '\n'))).rows).toBe(1);
  for (const event of [{ ...f.event, user_id: 9007199254740992 }, { ...f.event, site_id: '2' }, { ...f.event, timestamp: '2024-01-01 24:02:00' }, { ...f.event, 'meta.value': [] }, { ...f.event, revenue_source_amount: '1234567890123456.789' }]) {
    await expect(inspectCeRows(table, partition, input(canonical(event) + '\n'))).rejects.toThrow();
  }
  await expect(inspectCeRows(table, partition, input(canonical(f.event)))).rejects.toThrow('truncated');
  await expect(inspectCeRows(table, partition, input(''))).rejects.toThrow('truncated');
  const s = f.tables.find(t => t.name === 'sessions_v2')!, sp = f.partitions[1]!;
  expect(() => validateCeRow(s, sp, { ...f.session, sign: '-1' })).toThrow('positive');
  await expect(inspectCeRows(s, { ...sp, rows: 2 }, input([f.session, f.session].map(canonical).join('\n') + '\n'))).rejects.toThrow('multiple effective');
});

test('manifest validation rejects traversal, unknown engines/columns, duplicates and package symlinks', async () => {
  const f = ceFixture(), dir = await directory(), manifest = await exportCePackage(exportOptions(f.source, dir));
  for (const broken of [ { ...manifest, files: [...manifest.files, manifest.files[0]] }, { ...manifest, files: [{ ...manifest.files[0], filename: '../outside' }, ...manifest.files.slice(1)] }, { ...manifest, partitions: [...manifest.partitions, manifest.partitions[0]] } ]) expect(() => validCeManifest(broken)).toThrow();
  expect(() => validateTable({ ...f.tables[0]!, engine: 'Distributed' })).toThrow();
  const session = f.tables.find(t => t.name === 'sessions_v2')!;
  expect(() => validateTable({ ...session, engineFull: 'VersionedCollapsingMergeTree(sign, timestamp)' })).toThrow();
  expect(() => validateTable({ ...session, columns: [...session.columns, { name: 'unknown_secret', type: 'String' }] })).toThrow();
  const file = manifest.files[0]!, outside = join(await directory(), 'outside.ndjson');
  await writeFile(outside, await readFile(join(dir, file.filename))); await rm(join(dir, file.filename)); await symlink(outside, join(dir, file.filename));
  await expect(verifyCePackage(dir)).rejects.toThrow();
});

test('ClickHouse read uses FINAL, UTC start boundaries, bounded settings and string projection without leaking failures', async () => {
  const f = ceFixture(), t = f.tables.find(t => t.name === 'sessions_v2')!, requests: {url:URL;body:string}[] = [];
  const reader = new ClickHouseReader({ url: 'http://127.0.0.1:8123', database: 'snapshot', user: 'reader', password: 'PRIVATE_PASSWORD', fetch: (async (url: any, init: any) => { requests.push({url:new URL(url),body:init.body}); return new Response(''); }) as unknown as typeof fetch });
  for await (const _ of reader.rows(t, f.partitions[1]!)) {}
  expect(requests[0]!.body).toContain('`sessions_v2` FINAL'); expect(requests[0]!.body).not.toContain('sign=1');
  expect(requests[0]!.body).toContain('`start` >='); expect(requests[0]!.url.searchParams.get('optimize_move_to_prewhere')).toBe('0');
  expect(requests[0]!.url.searchParams.get('readonly')).toBe('1'); expect(requests[0]!.url.searchParams.get('max_threads')).toBe('1');
  expect(ceProjection(f.tables[0]!.columns)).toContain('toString(`revenue_source_amount`)');
  const failed = new ClickHouseReader({ url: 'http://127.0.0.1:8123', database: 'snapshot', user: 'reader', password: '', fetch: (async () => new Response('PRIVATE_PASSWORD', {status:500})) as unknown as typeof fetch });
  try { await failed.inspect(); throw new Error('expected refusal'); } catch (e: any) { expect(e.message).not.toContain('PRIVATE_PASSWORD'); expect(e.message).toContain('HTTP 500'); }
});


test('CE config preserves UUID shield IDs and Nanoid tracker IDs while rejecting numeric precision loss and malformed metadata', () => {
  const f = ceFixture();
  f.config.tables.shield_rules_ip = [{id:'4c51ec2d-8117-4948-b4f1-63f406fbb351',site_id:'1',inet:'192.0.2.0/24',action:'deny'}];
  f.config.tables.tracker_script_configuration = [{id:'pa-123456789012345678901',site_id:'1',outbound_links:true}];
  expect(()=>validConfig(f.config,['1'])).not.toThrow();
  f.config.tables.sites![0]!.id = 9007199254740992;
  expect(()=>validConfig(f.config,['1'])).toThrow('source string type');
  f.config.tables.sites![0]!.id = '1';
  (f.config.rotationRequired as unknown[]).push({secret:'bad'});
  expect(()=>validConfig(f.config,['1'])).toThrow('metadata');
});

test('CE compatibility columns preserve legacy channel and geography aliases without widening unknown-column acceptance', async () => {
  const f = ceFixture();
  const event = f.tables.find(t => t.name === 'events_v2')!;
  event.columns.push(
    { name: 'city', type: 'UInt32' },
    { name: 'country', type: 'LowCardinality(FixedString(2))' },
    { name: 'city_name', type: 'String' },
    { name: 'channel', type: 'LowCardinality(String)' },
  );
  const extras = { city: '1796236', country: 'CN', city_name: 'Shanghai', channel: 'Organic Search' };
  f.rows.events_v2 = f.rows.events_v2!.map(row => ({ ...row as object, ...extras }));
  const dir = await directory();
  const manifest = await exportCePackage(exportOptions(f.source, dir));
  expect((await verifyCePackage(dir)).rows).toBe(4);
  const file = manifest.files.find(file => file.table === 'events_v2')!;
  const rows = (await readFile(join(dir, file.filename), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject(extras);
  expect(rows[1]).toEqual(rows[0]);
  expect(() => validateTable({ ...event, columns: [...event.columns, { name: 'unrecognized_alias', type: 'String' }] })).toThrow('Unsupported CE columns');
  expect(() => validateTable({ ...event, columns: event.columns.map(c => c.name === 'city' ? { ...c, type: 'String' } : c) })).toThrow('expected semantics');
  const sessions = f.tables.find(t => t.name === 'sessions_v2')!;
  expect(() => validateTable({ ...sessions, columns: [...sessions.columns, { name: 'entry_page_hostname', type: 'String' }] })).not.toThrow();
  const locations = f.tables.find(t => t.name === 'imported_locations')!;
  expect(() => validateTable({ ...locations, columns: [...locations.columns, { name: 'country_name', type: 'String' }, { name: 'region_name', type: 'String' }] })).not.toThrow();
});
