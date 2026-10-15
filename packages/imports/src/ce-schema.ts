import { createHash } from 'node:crypto';
import { day, schemas } from './schema';

export const ceVersion = 'v3.2.1';
export const ceFormat = 'mizu-plausible-ce/1';
export const ceLimits = { recordBytes: 2 * 1024 ** 2, fileBytes: 2 * 1024 ** 3, totalBytes: 128 * 1024 ** 3, manifestBytes: 8 * 1024 ** 2, configBytes: 16 * 1024 ** 2, files: 40_000, rowsPerFile: 10_000_000, configRows: 100_000 };
export class CeMigrationError extends Error {}
export function fail(message: string): never { throw new CeMigrationError(message); }
export const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
export const canonical = (value: unknown): string => JSON.stringify(value, (_key, v) => typeof v === 'bigint' ? v.toString() : v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
export function uint64(input: unknown): string {
  if (typeof input !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(input) || BigInt(input) > 18446744073709551615n) fail('Invalid CE UInt64 identifier');
  return input;
}
export function snapshotId(input: unknown): string {
  if (typeof input !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,79}$/.test(input)) fail('Snapshot ID must contain 8–80 letters, digits, underscores or hyphens');
  return input;
}
export const dimensions = ['hostname', 'referrer', 'referrer_source', 'click_id_param', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'country_code', 'subdivision1_code', 'subdivision2_code', 'city_geoname_id', 'screen_size', 'operating_system', 'operating_system_version', 'browser', 'browser_version', 'acquisition_channel'];
// CE installations can retain compatibility aliases and the former channel column.
// Export them explicitly so the original values remain available in the audit rows.
const compatibilityDimensions = ['city', 'country', 'device', 'os', 'os_version', 'region', 'screen', 'source', 'country_name', 'region_name', 'city_name', 'channel'];
export const ceColumns: Record<string, readonly string[]> = {
  events_v2: ['site_id', 'user_id', 'session_id', 'timestamp', 'name', 'pathname', 'meta.key', 'meta.value', 'scroll_depth', 'engagement_time', 'revenue_source_amount', 'revenue_source_currency', 'revenue_reporting_amount', 'revenue_reporting_currency', ...dimensions, ...compatibilityDimensions],
  sessions_v2: ['site_id', 'user_id', 'session_id', 'start', 'timestamp', 'duration', 'is_bounce', 'entry_page', 'exit_page', 'entry_page_hostname', 'exit_page_hostname', 'pageviews', 'events', 'sign', 'entry_meta.key', 'entry_meta.value', 'transferred_from', ...dimensions, ...compatibilityDimensions],
  ...Object.fromEntries(Object.entries(schemas).map(([table, fields]) => [table, ['site_id', 'import_id', ...Object.keys(fields), ...(table === 'imported_pages' ? ['exits', 'time_on_page', 'active_visitors', 'scroll_depth', 'pageleave_visitors'] : []), ...(table === 'imported_locations' ? ['country_name', 'region_name'] : [])]])),
};
export const ceTables = Object.keys(ceColumns);
export type CeColumn = { name: string; type: string };
export type CeTable = { name: string; engine: string; engineFull: string; sortingKey: string; partitionKey: string; columns: CeColumn[] };
export type CePartition = { table: string; siteId: string; day: string; rows: number };
export type CeFile = CePartition & { filename: string; bytes: number; sha256: string };
export type CeConfig = { tables: Record<string, Record<string, unknown>[]>; missingTables: string[]; missingColumns: Record<string, string[]>; rotationRequired: string[] };
export type CeManifest = {
  format: typeof ceFormat; version: string; snapshotId: string; createdAt: string; state: 'exporting' | 'complete'; siteIds: string[];
  sourceFingerprint: string; tables: CeTable[]; partitions: CePartition[]; files: CeFile[];
  config: { filename: 'config.json'; bytes: number; sha256: string };
  semantics: { sessions: 'FINAL'; partitionTime: 'UTC'; eventOrder: 'timestamp-only'; identity: 'snapshot-file-row' };
};
export const ceFilename = (p: CePartition) => `${p.table}--${p.siteId}--${p.day}.ndjson`;
export function validPartition(p: CePartition) {
  if (!ceTables.includes(p.table) || uint64(p.siteId) === '0') fail('Invalid CE partition');
  day(p.day);
  if (!Number.isSafeInteger(p.rows) || p.rows < 1 || p.rows > ceLimits.rowsPerFile) fail('CE partition exceeds row limit');
  return p;
}
export function validateTable(t: CeTable) {
  if (!ceTables.includes(t.name) || !t.columns.length || t.columns.length > 80 || new Set(t.columns.map(c => c.name)).size !== t.columns.length) fail('Unsupported CE table schema');
  const names = t.columns.map(c => c.name);
  const required = t.name === 'events_v2' ? ['site_id', 'user_id', 'session_id', 'timestamp', 'name', 'pathname', 'meta.key', 'meta.value'] : t.name === 'sessions_v2' ? ['site_id', 'user_id', 'session_id', 'start', 'timestamp', 'sign', 'events', 'pageviews', 'duration', 'is_bounce', 'entry_page', 'exit_page'] : ['site_id', 'import_id', 'date'];
  if (required.some(c => !names.includes(c)) || names.some(c => !ceColumns[t.name]!.includes(c))) fail('Unsupported CE columns; explicit adapter update required');
  if (t.columns.some(c => !/^(?:(?:LowCardinality|Nullable)\()?(?:String|FixedString\(\d+\)|U?Int(?:8|16|32|64)|Date|DateTime(?:\('[A-Za-z_\/+-]+'\))?|Decimal\(\d+, ?\d+\)|Decimal64\(3\)|Array\(String\))\)?$/.test(c.type))) fail('Unsupported CE column type');
  for (const id of ['site_id', 'user_id', 'session_id']) if (names.includes(id) && t.columns.find(c => c.name === id)!.type !== 'UInt64') fail('Unsupported CE identifier type');
  for (const c of t.columns) {
    const bare = c.type.replace(/^LowCardinality\((.*)\)$/, '$1');
    const imported = t.name.startsWith('imported_');
    const kind = (schemas as Record<string, Record<string, string>>)[t.name]?.[c.name];
    let valid: boolean;
    if (['site_id', 'user_id', 'session_id', 'import_id'].includes(c.name)) valid = bare === 'UInt64';
    else if (['timestamp', 'start'].includes(c.name)) valid = /^DateTime(?:\('[A-Za-z_\/+-]+'\))?$/.test(bare);
    else if (c.name === 'date') valid = bare === 'Date';
    else if (c.name.endsWith('.key') || c.name.endsWith('.value')) valid = bare === 'Array(String)';
    else if (c.name.startsWith('revenue_') && c.name.endsWith('_amount')) valid = /^Nullable\(Decimal(?:64\(3\)|\(18, ?3\))\)$/.test(bare);
    else if (c.name === 'sign') valid = bare === 'Int8';
    else if (t.name === 'sessions_v2' && ['pageviews', 'events'].includes(c.name)) valid = bare === 'Int32';
    else if (['duration', 'engagement_time', 'city_geoname_id'].includes(c.name) || (!imported && c.name === 'city')) valid = bare === 'UInt32';
    else if (!imported && ['is_bounce', 'scroll_depth'].includes(c.name)) valid = bare === 'UInt8';
    else if (imported && (kind === 'u32' || kind === 'u64' || ['exits', 'time_on_page', 'active_visitors', 'scroll_depth', 'pageleave_visitors'].includes(c.name))) valid = /^(?:Nullable\()?UInt(?:32|64)\)?$/.test(bare);
    else valid = /^(String|FixedString\(\d+\))$/.test(bare);
    if (!valid) fail('CE column type does not match its expected semantics');
  }
  if (t.name === 'sessions_v2') {
    // CE 3.2.1 uses the event count as the collapsing version. A plain WHERE sign=1 would retain cancelled revisions.
    if (!['VersionedCollapsingMergeTree', 'ReplicatedVersionedCollapsingMergeTree'].includes(t.engine) || !t.engineFull.startsWith(t.engine + '(') || !/(?:\(|,)\s*sign,\s*events\)(?:\s|$)/.test(t.engineFull) || !['site_id,toDate(start),user_id,session_id', 'site_id,toDate(start),user_id,session_id,events'].includes(t.sortingKey.replaceAll(' ', '')) || t.partitionKey.replaceAll(' ', '') !== 'toYYYYMM(start)') fail('Unsupported CE session engine or sorting key');
  } else if (!['MergeTree', 'ReplicatedMergeTree'].includes(t.engine)) fail('Unsupported CE event/history engine');
}
/** All numeric and timestamp scalars are exported as strings by ClickHouse, before JSON parsing. */
export function validateCeRow(t: CeTable, p: CePartition, value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('Invalid CE record');
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== t.columns.length || t.columns.some(c => !Object.hasOwn(row, c.name))) fail('CE record columns do not match the manifest');
  for (const c of t.columns) {
    const v = row[c.name];
    if (v === null && c.type.startsWith('Nullable(')) continue;
    if (c.type === 'Array(String)') { if (!Array.isArray(v) || v.length > 1000 || v.some(x => typeof x !== 'string')) fail('Invalid CE property array'); continue; }
    if (typeof v !== 'string') fail('CE scalar must be a string (precision protection)');
    const numericType = c.type.replace(/^Nullable\((.*)\)$/, '$1');
    if (/^(U?Int)/.test(numericType)) {
      const signed = numericType[0] === 'I', bits = Number(numericType.match(/\d+/)![0]);
      if (!/^-?(0|[1-9]\d*)$/.test(v) || v.length > 21) fail('Invalid CE integer');
      const n = BigInt(v), hi = 1n << BigInt(signed ? bits - 1 : bits);
      if (n < (signed ? -hi : 0n) || n >= hi) fail('CE integer exceeds its source type');
    }
    if (c.type.includes('Decimal')) {
      if (!/^-?\d{1,18}(\.\d{1,3})?$/.test(v)) fail('Invalid CE decimal');
      const [whole, fraction = ''] = v.replace(/^-/, '').split('.');
      if (BigInt(whole!) * 1000n + BigInt(fraction.padEnd(3, '0')) >= 10n ** 18n) fail('CE decimal exceeds source precision');
    }
  }
  if (row.site_id !== p.siteId) fail('CE record belongs to another site');
  const time = t.name === 'events_v2' ? row.timestamp : t.name === 'sessions_v2' ? row.start : row.date;
  if (typeof time !== 'string' || time.slice(0, 10) !== p.day) fail('CE record is outside its UTC partition');
  if (t.name === 'events_v2' || t.name === 'sessions_v2') {
    for (const key of t.name === 'sessions_v2' ? ['timestamp', 'start'] : ['timestamp']) {
      const v = row[key];
      if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(v) || !Number.isFinite(Date.parse(v.replace(' ', 'T') + 'Z')) || new Date(v.replace(' ', 'T') + 'Z').toISOString().slice(0, 19).replace('T', ' ') !== v) fail('Invalid CE timestamp');
    }
    const prefix = t.name === 'events_v2' ? 'meta' : 'entry_meta';
    if (row[`${prefix}.key`] && (row[`${prefix}.key`] as unknown[]).length !== (row[`${prefix}.value`] as unknown[])?.length) fail('CE property arrays have different lengths');
  }
  if (t.name === 'sessions_v2' && (row.sign !== '1' || BigInt(row.events as string) < 1n || BigInt(row.pageviews as string) < 0n || (row.timestamp as string) < (row.start as string))) fail('CE session did not collapse to a valid positive version');
  return row;
}
/** A file position is an ingestion identity only, never evidence of behavioral event order. */
export function ceReceiptId(snapshot: string, file: CeFile, row: number) {
  snapshotId(snapshot); validPartition(file);
  if (!/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(row) || row < 0 || row >= file.rows) fail('Invalid CE receipt position');
  return 'ce_' + sha(`${snapshot}\n${ceFilename(file)}\n${file.sha256}\n${row}`);
}
