import { HttpError, validTimezone } from '@evumi/shared';

const counts = { visitors: 'u64', visits: 'u64', visit_duration: 'u64', bounces: 'u32', pageviews: 'u64' } as const;
export const schemas = {
  imported_visitors: { date: 'date', ...counts, bounces: 'u64' },
  imported_sources: { date: 'date', source: 'string', channel: 'string', referrer: 'string', utm_source: 'string', utm_medium: 'string', utm_campaign: 'string', utm_content: 'string', utm_term: 'string', ...counts },
  imported_pages: { date: 'date', hostname: 'string', page: 'string', visitors: 'u64', visits: 'u64', pageviews: 'u64', total_scroll_depth: 'u64', total_scroll_depth_visits: 'u64', total_time_on_page: 'u64', total_time_on_page_visits: 'u64' },
  imported_entry_pages: { date: 'date', entry_page: 'string', visitors: 'u64', entrances: 'u64', visit_duration: 'u64', bounces: 'u32', pageviews: 'u64' },
  imported_exit_pages: { date: 'date', exit_page: 'string', visitors: 'u64', exits: 'u64', visit_duration: 'u64', bounces: 'u32', pageviews: 'u64' },
  imported_custom_events: { date: 'date', name: 'string', link_url: 'string', path: 'string', visitors: 'u64', events: 'u64' },
  imported_locations: { date: 'date', country: 'string', region: 'string', city: 'u64', city_name: 'string', ...counts },
  imported_devices: { date: 'date', device: 'string', ...counts },
  imported_browsers: { date: 'date', browser: 'string', browser_version: 'string', ...counts },
  imported_operating_systems: { date: 'date', operating_system: 'string', operating_system_version: 'string', ...counts },
} as const;
export type Dataset = keyof typeof schemas;
export type ColumnType = 'date' | 'string' | 'u32' | 'u64';
export type ImportRow = Record<string, string | null>;
export type ImportFile = { filename: string; dataset: Dataset; startDate: string; endDate: string; columns: string[] };
export type ParsedFile = ImportFile & { sha256: string; crc32: number; rows: number; bytes: number; totals: Record<string, string | null> };
export type ImportChunk = { file: ImportFile; offset: number; rows: ImportRow[] };
export type ImportSpec = { id: string; teamId: string; siteId: string; timezone: string; source: string };
export type SourceFile = { path: string; filename: string };
export const metricColumns = (table: Dataset) => Object.entries(schemas[table]).filter(([key, kind]) => key !== 'city' && (kind === 'u32' || kind === 'u64')).map(([key]) => key);

export function dataset(input: unknown): Dataset {
  if (typeof input !== 'string' || !Object.hasOwn(schemas, input)) throw new HttpError(422, 'Unsupported import dataset');
  return input as Dataset;
}
export function day(input: unknown): string {
  if (typeof input !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input) || input < '0001-01-01') throw new HttpError(422, 'Invalid import date');
  const time = Date.parse(`${input}T00:00:00Z`);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== input) throw new HttpError(422, 'Invalid import date');
  return input;
}
export function parseFilename(filename: string): Omit<ImportFile, 'columns'> {
  const match = /^(imported_[a-z_]+)_(\d{4})(\d{2})(\d{2})_(\d{4})(\d{2})(\d{2})\.csv$/.exec(filename);
  if (!match) throw new HttpError(422, 'Use the official imported_TABLE_YYYYMMDD_YYYYMMDD.csv filename');
  const startDate = day(`${match[2]}-${match[3]}-${match[4]}`), endDate = day(`${match[5]}-${match[6]}-${match[7]}`);
  if (startDate > endDate || endDate === '9999-12-31') throw new HttpError(422, 'Invalid import date range');
  return { filename, dataset: dataset(match[1]), startDate, endDate };
}
export function validColumns(table: Dataset, input: unknown): string[] {
  if (!Array.isArray(input) || input.length > 32 || !input.includes('date') || new Set(input).size !== input.length || input.some(k => typeof k !== 'string' || !Object.hasOwn(schemas[table], k)))
    throw new HttpError(422, 'CSV headers must be unique supported columns and include date');
  return input;
}
export function normalizeRow(file: ImportFile, input: unknown): ImportRow {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(422, 'Invalid CSV record');
  const raw = input as Record<string, unknown>, row: ImportRow = {};
  if (Object.keys(raw).length !== file.columns.length || file.columns.some(k => !Object.hasOwn(raw, k))) throw new HttpError(422, 'CSV record has unexpected columns');
  for (const column of file.columns) {
    const kind = (schemas[file.dataset] as Record<string, ColumnType>)[column]!, value = raw[column];
    if (value !== null && (typeof value !== 'string' || value.length > 8192 || value.includes('\0'))) throw new HttpError(422, `Invalid CSV value in ${column}`);
    if (kind === 'date') {
      row[column] = day(value);
      if (row[column]! < file.startDate || row[column]! > file.endDate) throw new HttpError(422, 'CSV row date is outside the filename range');
    } else if (kind === 'string') row[column] = value === '\\N' ? null : value as string | null;
    else if (value === null || value === '' || value === '\\N') row[column] = null;
    else {
      if (!/^\d{1,20}$/.test(value as string)) throw new HttpError(422, `Invalid unsigned count in ${column}`);
      const number = BigInt(value as string), max = kind === 'u32' ? 4294967295n : 18446744073709551615n;
      if (number > max) throw new HttpError(422, `Count exceeds ${kind} in ${column}`);
      row[column] = number.toString();
    }
  }
  return row;
}
export function validSpec(input: ImportSpec): ImportSpec {
  for (const key of ['id','teamId','siteId','source'] as const)
    if (typeof input[key] !== 'string' || !input[key].length || input[key].length > 200 || /[\x00-\x1f]/.test(input[key])) throw new HttpError(422, `Invalid import ${key}`);
  validTimezone(input.timezone);
  return { id: input.id, teamId: input.teamId, siteId: input.siteId, timezone: input.timezone, source: input.source };
}
