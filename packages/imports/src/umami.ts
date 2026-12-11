import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parse } from 'csv-parse';
import { HttpError, normalizeDomain, shiftStatsDate, statsDate, statsDayStart, validTimezone } from '@evumi/shared';
import { importLimits, walkSources } from './reader';
import { day, metricColumns, normalizeRow, type Dataset, type ImportChunk, type ImportFile, type ImportRow, type ParsedFile, type SourceFile } from './schema';

/**
 * Umami history import.
 *
 * The input is Umami's event export: one row per pageview or custom event, with the session
 * columns on every row. That is the layout of Umami Cloud's `website_event` table (ClickHouse),
 * which the Cloud data export writes as gzip-compressed CSV, and the layout the documented
 * `psql`/`mysql` queries produce for a self-hosted database (see docs/umami-imports.md).
 *
 * Rows are grouped into calendar days of the import timezone and reduced to the same ten daily
 * datasets a Plausible CSV import provides, so the existing staging, preview, publish and revoke
 * steps apply unchanged. Memory is bounded by one day of events: the first pass spreads rows
 * over per-day work files, the second reduces one day at a time.
 */
export const umamiLimits = {
  compressedBytes: importLimits.compressedBytes,
  /** Uncompressed CSV bytes across the upload. */
  bytes: 4 * 1024 ** 3,
  entries: importLimits.entries,
  /** Event CSV files in one upload. */
  files: 32,
  /** Event rows read. */
  rows: 30_000_000,
  /** Imported events in a single calendar day; bounds the memory of the daily reduction. */
  dayEvents: 200_000,
  days: 3660,
  columns: 96,
  /** Daily rows produced across the ten datasets (the staging limit of every import). */
  outputRows: importLimits.rows,
  bufferBytes: 8 * 1024 * 1024,
  chunkRows: importLimits.chunkRows,
  chunkBytes: importLimits.chunkBytes,
  /** Malformed rows are skipped and counted; more than this share of the file fails the import. */
  invalidRows: 1000,
  invalidRatio: 0.01,
};
type Limits = typeof umamiLimits;
type Emit = (chunk: ImportChunk) => Promise<void>;

export type UmamiRange = {
  startDate?: string; endDate?: string;
  /** The site's own domains. A referrer on one of them is internal navigation, not a source. */
  hostnames?: string[];
};
export type UmamiOptions = UmamiRange & {
  timezone: string;
  /** A private directory for the per-day work files. It is created and removed here. */
  workDir: string;
  /** Earliest already collected event in [from, to), so the import ends the day before it. */
  firstEventAt?: (from: number, to: number) => Promise<number | null>;
  now?: number;
};
export type UmamiDetails = {
  format: 'umami-events';
  websiteId: string | null;
  /** How visits were told apart: Umami's own visit_id, or session and UTC hour when the column is missing. */
  visitKey: 'visit_id' | 'session_hour';
  files: { filename: string; bytes: number; sha256: string; rows: number }[];
  ignoredFiles: string[];
  range: { startDate: string; endDate: string; requestedStart: string | null; requestedEnd: string | null; collectedFrom: string | null; today: string };
  rows: {
    read: number; pageviews: number; events: number;
    skipped: { invalid: number; otherEventTypes: number; outsideRequestedRange: number; collectedData: number; unfinishedDay: number };
  };
  /** Optional export columns that were absent, so their reports are empty rather than zero. */
  missingColumns: string[];
};

const requiredColumns = ['session_id', 'created_at', 'event_type', 'url_path'] as const;
const optionalColumns = ['website_id', 'visit_id', 'event_name', 'hostname', 'url_query', 'referrer_domain', 'referrer_path',
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'browser', 'os', 'device', 'country', 'region', 'city'] as const;
const usedColumns = new Set<string>([...requiredColumns, ...optionalColumns]);

/** Umami stores the `detect-browser` name; Evumi reports the family its own classifier uses. */
const browsers: Record<string, string> = {
  android: 'Android Browser', aol: 'AOL', bb10: 'BlackBerry', beaker: 'Beaker', chrome: 'Chrome', 'chromium-webview': 'Mobile App', crios: 'Chrome',
  curl: 'curl', edge: 'Edge', 'edge-chromium': 'Edge', 'edge-ios': 'Edge', facebook: 'Facebook', firefox: 'Firefox', fxios: 'Firefox', ie: 'IE',
  instagram: 'Instagram', ios: 'Safari', 'ios-webview': 'Mobile App', kakaotalk: 'KakaoTalk', miui: 'MIUI Browser', netfront: 'NetFront', opera: 'Opera',
  'opera-mini': 'Opera Mini', phantomjs: 'PhantomJS', pie: 'IE', safari: 'Safari', samsung: 'Samsung Internet', searchbot: 'Searchbot', silk: 'Silk',
  yandexbrowser: 'Yandex',
};
const systems: Record<string, string> = {
  'android os': 'Android', 'chrome os': 'Chrome OS', 'mac os': 'macOS', ios: 'iOS', linux: 'Linux', 'sun os': 'SunOS', 'open bsd': 'OpenBSD',
  'blackberry os': 'BlackBerry OS', 'windows mobile': 'Windows Mobile', 'amazon os': 'Fire OS',
};
const devices: Record<string, string> = { desktop: 'Desktop', laptop: 'Desktop', mobile: 'Mobile', tablet: 'Tablet' };

export function umamiBrowser(value: string) {
  return browsers[value.toLowerCase()] ?? value;
}
/** `Windows 10` becomes Windows with version 10; other systems have no version in Umami. */
export function umamiSystem(value: string): [name: string, version: string] {
  const windows = /^windows (?!mobile)(.+)$/i.exec(value);
  if (windows) return ['Windows', /^(server )?[\d.]+$/i.test(windows[1]!) || /^(xp|vista|me|ce|2000|95|98)$/i.test(windows[1]!) ? windows[1]! : ''];
  return [systems[value.toLowerCase()] ?? value, ''];
}
/** Umami's `laptop` is a desktop browser on a screen up to 1920 px wide; Evumi has no such class. */
export function umamiDevice(value: string) {
  const key = value.toLowerCase();
  return devices[key] ?? (key ? key[0]!.toUpperCase() + key.slice(1) : '');
}
/**
 * `2024-05-01 10:20:30` (ClickHouse and the documented queries, UTC), optionally with
 * fractional seconds, a `T` separator, `Z` or a numeric offset as PostgreSQL prints timestamptz.
 */
export function umamiTime(value: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?: ?(Z|UTC|[+-]\d{2}(?::?\d{2})?))?$/.exec(value.trim());
  if (!m) return NaN;
  const [year, month, date, hour, minute, second] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number) as [number, number, number, number, number, number];
  const at = Date.UTC(year, month - 1, date, hour, minute, second);
  // Date.UTC rolls 02-31 over to March; such a row is not a real instant.
  const check = new Date(at);
  if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== date || hour > 23 || minute > 59 || second > 59) return NaN;
  const zone = m[8];
  let offset = 0;
  if (zone && zone !== 'Z' && zone !== 'UTC') {
    const z = /^([+-])(\d{2}):?(\d{2})?$/.exec(zone)!;
    offset = (z[1] === '-' ? -1 : 1) * (Number(z[2]) * 60 + Number(z[3] || 0)) * 60_000;
  }
  return at - offset + Math.floor(Number(`0.${m[7] || 0}`) * 1000);
}

/** The local calendar day of an instant. Offsets change on quarter hours, so a 15-minute bucket has one day. */
function dayResolver(timezone: string) {
  const format = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const cache = new Map<number, string>();
  return (at: number) => {
    const bucket = Math.floor(at / 900_000);
    let value = cache.get(bucket);
    if (value === undefined) {
      const parts = format.formatToParts(bucket * 900_000);
      value = ['year', 'month', 'day'].map(k => parts.find(p => p.type === k)!.value).join('-');
      if (cache.size >= 65_536) cache.clear();
      cache.set(bucket, value);
    }
    return value;
  };
}

const crcTable = Array.from({ length: 256 }, (_, i) => { let n = i; for (let j = 0; j < 8; j++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
const stripNull = (value: string) => (value.includes('\0') ? value.replaceAll('\0', '') : value);
const text = (value: unknown, max: number) => {
  if (typeof value !== 'string' || value === '\\N') return '';
  const clean = stripNull(value);
  return clean.length > max ? clean.slice(0, max) : clean;
};
const decodePath = (path: string) => { try { return stripNull(decodeURIComponent(path)); } catch { return stripNull(path); } };
class NotAnEventFile extends Error {}

/** One accepted row, as written to its day's work file. */
type EventRecord = [at: number, kind: 1 | 2, session: string, visit: string, hostname: string, path: string, name: string,
  source: string, referrer: string, utmSource: string, utmMedium: string, utmCampaign: string, utmContent: string, utmTerm: string,
  browser: string, system: string, systemVersion: string, device: string, country: string, region: string, city: string];

type IdSet = number | Set<number>;
const addId = (set: IdSet, id: number): IdSet => {
  if (typeof set === 'number') return set === id ? set : new Set([set, id]);
  set.add(id);
  return set;
};
const countIds = (set: IdSet) => (typeof set === 'number' ? 1 : set.size);

type Group = { visitors: IdSet; visits: number; duration: number; bounces: number; pageviews: number };
/** A visit of one day. Its dimensions are numbers into that day's tuple tables, taken from its first pageview. */
type Visit = { index: number; min: number; max: number; pageviews: number; custom: boolean; first: number; last: number; entry: number; exit: number; source: number; location: number; device: number; browser: number; system: number };

const visitMetrics = ['visitors', 'visits', 'visit_duration', 'bounces', 'pageviews'];
const outputs: { dataset: Dataset; columns: string[] }[] = [
  { dataset: 'imported_visitors', columns: ['date', ...visitMetrics] },
  { dataset: 'imported_sources', columns: ['date', 'source', 'referrer', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', ...visitMetrics] },
  { dataset: 'imported_pages', columns: ['date', 'hostname', 'page', 'visitors', 'visits', 'pageviews'] },
  { dataset: 'imported_entry_pages', columns: ['date', 'entry_page', 'visitors', 'entrances', 'visit_duration', 'bounces', 'pageviews'] },
  { dataset: 'imported_exit_pages', columns: ['date', 'exit_page', 'visitors', 'exits', 'visit_duration', 'bounces', 'pageviews'] },
  { dataset: 'imported_custom_events', columns: ['date', 'name', 'visitors', 'events'] },
  { dataset: 'imported_locations', columns: ['date', 'country', 'region', 'city_name', ...visitMetrics] },
  { dataset: 'imported_devices', columns: ['date', 'device', ...visitMetrics] },
  { dataset: 'imported_browsers', columns: ['date', 'browser', ...visitMetrics] },
  { dataset: 'imported_operating_systems', columns: ['date', 'operating_system', 'operating_system_version', ...visitMetrics] },
];

/** Collects one synthesized dataset file: bounded chunks to the store, running checksum and totals. */
class DatasetWriter {
  readonly file: ImportFile;
  private chunk: ImportRow[] = [];
  private chunkBytes = 0;
  private offset = 0;
  private hash = createHash('sha256');
  private crc = 0xffffffff;
  private bytes = 0;
  private totals: Record<string, bigint> = {};
  rows = 0;
  constructor(dataset: Dataset, columns: string[], startDate: string, endDate: string, private emit: Emit, private cap: Limits) {
    const compact = (value: string) => value.replaceAll('-', '');
    this.file = { filename: `${dataset}_${compact(startDate)}_${compact(endDate)}.csv`, dataset, startDate, endDate, columns };
  }
  async push(values: Record<string, string>) {
    const row = normalizeRow(this.file, Object.fromEntries(this.file.columns.map(k => [k, values[k] ?? null])));
    const line = Buffer.from(JSON.stringify(this.file.columns.map(k => row[k])) + '\n');
    this.hash.update(line); this.bytes += line.length;
    for (const byte of line) this.crc = crcTable[(this.crc ^ byte) & 255]! ^ (this.crc >>> 8);
    for (const column of metricColumns(this.file.dataset)) if (row[column] != null) this.totals[column] = (this.totals[column] ?? 0n) + BigInt(row[column]!);
    this.rows++; this.chunk.push(row); this.chunkBytes += line.length + this.file.columns.join('').length;
    if (this.chunk.length >= this.cap.chunkRows || this.chunkBytes >= this.cap.chunkBytes) await this.flush();
  }
  async flush() {
    if (!this.chunk.length) return;
    const rows = this.chunk;
    this.chunk = []; this.chunkBytes = 0;
    await this.emit({ file: this.file, offset: this.offset, rows });
    this.offset += rows.length;
  }
  parsed(): ParsedFile {
    // A metric column the file does not have stays unavailable; one it has totals to zero when empty.
    const totals = Object.fromEntries(metricColumns(this.file.dataset).map(k => [k, this.file.columns.includes(k) ? (this.totals[k] ?? 0n).toString() : null]));
    return { ...this.file, sha256: this.hash.digest('hex'), crc32: (this.crc ^ 0xffffffff) >>> 0, rows: this.rows, bytes: this.bytes, totals };
  }
}

export async function readUmamiBundle(sources: SourceFile[], options: UmamiOptions, emit: Emit, limits: Partial<Limits> = {}): Promise<{ files: ParsedFile[]; sha256: string; bytes: number; rows: number; details: UmamiDetails }> {
  const cap = { ...umamiLimits, ...limits }, timezone = validTimezone(options.timezone), now = options.now ?? Date.now();
  const requestedStart = options.startDate === undefined ? null : day(options.startDate), requestedEnd = options.endDate === undefined ? null : day(options.endDate);
  if (requestedStart && requestedEnd && requestedStart > requestedEnd) throw new HttpError(422, 'Invalid import date range');
  if (!sources.length || sources.length > cap.files) throw new HttpError(422, 'Invalid number of import files');
  const today = statsDate(now, timezone), localDay = dayResolver(timezone), own = new Set((options.hostnames ?? []).map(normalizeDomain));
  const details: UmamiDetails = {
    format: 'umami-events', websiteId: null, visitKey: 'visit_id', files: [], ignoredFiles: [],
    range: { startDate: '', endDate: '', requestedStart, requestedEnd, collectedFrom: null, today },
    rows: { read: 0, pageviews: 0, events: 0, skipped: { invalid: 0, otherEventTypes: 0, outsideRequestedRange: 0, collectedData: 0, unfinishedDay: 0 } },
    missingColumns: [],
  };
  const skipped = details.rows.skipped, missing = new Set<string>(optionalColumns);
  // Per-day work files. Rows wait in memory up to bufferBytes, then go to their day's file.
  const buffers = new Map<string, string[]>(), counts = new Map<string, [pageviews: number, events: number]>();
  let buffered = 0, bytes = 0, sessionHour = false;
  const flush = async () => {
    for (const [name, lines] of buffers) await appendFile(join(options.workDir, `${name}.jsonl`), lines.join('\n') + '\n', { mode: 0o600 });
    buffers.clear(); buffered = 0;
  };

  const readEvents = async (filename: string, source: Readable, expectedCrc: number | undefined, single: boolean) => {
    const hash = createHash('sha256'), utf8 = new TextDecoder('utf-8', { fatal: true });
    let fileBytes = 0, crc = 0xffffffff, rows = 0, header: string[] | undefined;
    const tap = new Transform({ transform(data: Buffer, _encoding, done) {
      try {
        fileBytes += data.length;
        if (bytes + fileBytes > cap.bytes) throw new HttpError(413, 'Import exceeds uncompressed byte limit');
        utf8.decode(data, { stream: true }); hash.update(data);
        for (const byte of data) crc = crcTable[(crc ^ byte) & 255]! ^ (crc >>> 8);
        done(null, data);
      } catch (error) { done(error as Error); }
    }, flush(done) { try { utf8.decode(); done(); } catch (error) { done(error as Error); } } });
    const parser = parse({ bom: true, max_record_size: 65536, skip_empty_lines: true, columns: (names: unknown[]) => {
      if (names.length > cap.columns || names.some(name => typeof name !== 'string' || name.length > 64)) throw new HttpError(422, 'Umami export has too many or invalid columns');
      const normalized = (names as string[]).map(name => name.trim().toLowerCase());
      const kept = normalized.filter(name => usedColumns.has(name));
      if (new Set(kept).size !== kept.length) throw new HttpError(422, 'Umami export has duplicate columns');
      if (requiredColumns.some(name => !kept.includes(name))) throw new NotAnEventFile();
      header = kept;
      return normalized.map(name => usedColumns.has(name) ? name : false);
    } });
    const abort = new AbortController();
    const flowing = pipeline(source, tap, parser, { signal: abort.signal });
    void flowing.catch(() => {});
    try {
      for await (const input of parser as AsyncIterable<Record<string, string>>) {
        if (++details.rows.read > cap.rows) throw new HttpError(413, 'Umami export exceeds the event row limit');
        rows++;
        const kind = text(input.event_type, 16).trim();
        if (!/^\d{1,4}$/.test(kind)) { skipped.invalid++; continue; }
        // 1 is a pageview and 2 a custom event; link, pixel and performance rows are not website traffic.
        if (kind !== '1' && kind !== '2') { skipped.otherEventTypes++; continue; }
        const session = text(input.session_id, 80).trim(), at = umamiTime(text(input.created_at, 48));
        const name = kind === '2' ? text(input.event_name, 120).trim() : '';
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(session) || !Number.isFinite(at) || at < 946684800000 || at > now + 86400000 || (kind === '2' && !name)) { skipped.invalid++; continue; }
        const website = text(input.website_id, 80).trim();
        if (website) {
          if (!details.websiteId) details.websiteId = website.slice(0, 64);
          else if (details.websiteId !== website.slice(0, 64)) throw new HttpError(422, 'Umami export contains more than one website; export and import one website at a time');
        }
        const date = localDay(at);
        if ((requestedStart && date < requestedStart) || (requestedEnd && date > requestedEnd)) { skipped.outsideRequestedRange++; continue; }
        // A daily total cannot be combined with part of the same day collected natively.
        if (date >= today) { skipped.unfinishedDay++; continue; }
        const visitId = text(input.visit_id, 80).trim();
        let visit = visitId;
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(visitId)) { visit = `${session}|${Math.floor(at / 3_600_000)}`; sessionHour = true; }
        const hostname = normalizeDomain(text(input.hostname, 253));
        const query = text(input.url_query, 2000), params = /(?:^|[?&])(?:utm_|ref=|source=)/.test(query) ? new URLSearchParams(query) : null;
        const param = (key: string) => {
          const raw = params?.get(key);
          return raw ? stripNull(raw).slice(0, 500) : '';
        };
        const utm = (key: string) => text(input[key], 500) || param(key);
        const referrerHost = normalizeDomain(text(input.referrer_domain, 253)), external = !!referrerHost && referrerHost !== hostname && referrerHost !== 'localhost' && !own.has(referrerHost);
        const referrerPath = text(input.referrer_path, 500), utmSource = utm('utm_source');
        const sourceName = utmSource || param('source') || param('ref') || (external ? referrerHost : '');
        const referrer = external ? referrerHost + (referrerPath && referrerPath !== '/' ? (referrerPath.startsWith('/') ? '' : '/') + referrerPath : '') : '';
        let path = decodePath(text(input.url_path, 2000)).trimEnd() || '/';
        if (!path.startsWith('/')) path = '/' + path;
        const [system, systemVersion] = umamiSystem(text(input.os, 64).trim());
        const country = text(input.country, 8).trim().toUpperCase();
        const record: EventRecord = [at, kind === '1' ? 1 : 2, session, visit, hostname, path, name, sourceName, referrer, utmSource, utm('utm_medium'), utm('utm_campaign'), utm('utm_content'), utm('utm_term'),
          umamiBrowser(text(input.browser, 64).trim()), system, systemVersion, umamiDevice(text(input.device, 32).trim()), /^[A-Z]{2}$/.test(country) ? country : '', text(input.region, 32).trim(), text(input.city, 200).trim()];
        let count = counts.get(date);
        if (!count) {
          if (counts.size >= cap.days) throw new HttpError(413, 'Umami export spans too many days');
          counts.set(date, count = [0, 0]);
        }
        if (count[0] + count[1] >= cap.dayEvents) throw new HttpError(413, `Umami export has more than ${cap.dayEvents} events on ${date}`);
        count[kind === '1' ? 0 : 1]++;
        const line = JSON.stringify(record);
        let lines = buffers.get(date);
        if (!lines) buffers.set(date, lines = []);
        lines.push(line); buffered += line.length + 1;
        if (buffered >= cap.bufferBytes) await flush();
      }
      await flowing;
      if (!header) throw new NotAnEventFile();
      if (expectedCrc !== undefined && ((crc ^ 0xffffffff) >>> 0) !== expectedCrc) throw new HttpError(422, 'ZIP member checksum mismatch');
      for (const column of header) missing.delete(column);
      bytes += fileBytes;
      details.files.push({ filename, bytes: fileBytes, sha256: hash.digest('hex'), rows });
    } catch (error) {
      abort.abort(error); source.destroy(); tap.destroy(); parser.destroy(); await flowing.catch(() => {});
      if (error instanceof NotAnEventFile) {
        if (single) throw new HttpError(422, `Not an Umami event export: the CSV needs the columns ${requiredColumns.join(', ')}`);
        // An archive may carry event_data or session_data tables; they have no daily report to go to.
        details.rows.read -= rows; details.ignoredFiles.push(filename.slice(0, 200)); return;
      }
      if (error instanceof HttpError) throw error;
      // csv-parse errors can contain an entire record. Keep untrusted row contents out of logs/API errors.
      throw new HttpError(422, `Invalid CSV near record ${rows + 1}`);
    }
  };

  await rm(options.workDir, { recursive: true, force: true });
  await mkdir(options.workDir, { recursive: true, mode: 0o700 });
  try {
    // A lone CSV must be the event export; an archive may hold other tables beside it.
    const seen = new Set<string>(), single = sources.length === 1 && !/\.zip$/i.test(sources[0]!.filename);
    await walkSources(sources, cap, {
      accept: filename => {
        if (!/\.csv$/i.test(filename)) throw new HttpError(422, 'Umami imports accept a .csv or .csv.gz export, or a .zip of .csv files');
        if (seen.has(filename) || seen.size >= cap.files) throw new HttpError(422, 'Duplicate filename or too many import files');
        seen.add(filename);
      },
      read: (filename, stream, expectedCrc) => readEvents(filename, stream, expectedCrc, single),
      bytes: () => bytes,
    });
    await flush();
    if (!details.files.length) throw new HttpError(422, `No Umami event export found: a CSV needs the columns ${requiredColumns.join(', ')}`);
    if (skipped.invalid > Math.max(cap.invalidRows, details.rows.read * cap.invalidRatio)) throw new HttpError(422, `Umami export has ${skipped.invalid} malformed rows; check that it is an unmodified event export`);
    details.visitKey = sessionHour ? 'session_hour' : 'visit_id';
    details.missingColumns = [...missing].filter(column => column !== 'website_id' && column !== 'visit_id').sort();

    let days = [...counts.keys()].sort();
    if (days.length && options.firstEventAt) {
      // Collected events take precedence: the import ends the day before the first one in its range.
      const collected = await options.firstEventAt(statsDayStart(days[0]!, timezone), statsDayStart(shiftStatsDate(days.at(-1)!, 1), timezone));
      if (collected !== null) {
        const from = statsDate(collected, timezone);
        details.range.collectedFrom = from;
        for (const name of days.filter(name => name >= from)) { const [pageviews, events] = counts.get(name)!; skipped.collectedData += pageviews + events; counts.delete(name); }
        days = days.filter(name => name < from);
      }
    }
    if (!days.length) throw new HttpError(422, details.range.collectedFrom
      ? `This site already has collected data from ${details.range.collectedFrom}; the export has nothing earlier to import`
      : 'The Umami export has no pageviews or events in the import range');
    const startDate = days[0]!, endDate = days.at(-1)!;
    details.range.startDate = startDate; details.range.endDate = endDate;
    const writers = new Map(outputs.map(output => [output.dataset, new DatasetWriter(output.dataset, output.columns, startDate, endDate, emit, cap)]));
    let produced = 0;
    const write = async (dataset: Dataset, values: Record<string, string>) => {
      if (++produced > cap.outputRows) throw new HttpError(413, 'Import row limit reached');
      await writers.get(dataset)!.push(values);
    };
    for (const date of days) {
      const [pageviews, events] = counts.get(date)!;
      details.rows.pageviews += pageviews; details.rows.events += events;
      await reduceDay(join(options.workDir, `${date}.jsonl`), date, write);
    }
    const files: ParsedFile[] = [];
    for (const writer of writers.values()) { await writer.flush(); files.push(writer.parsed()); }
    const sha256 = createHash('sha256').update(JSON.stringify(files.map(f => [f.filename, f.sha256]).sort((a, b) => a[0]!.localeCompare(b[0]!)))).digest('hex');
    return { files, sha256, bytes, rows: details.rows.read, details };
  } finally {
    await rm(options.workDir, { recursive: true, force: true }).catch(() => {});
  }
}

const groupKey = (parts: string[]) => parts.join('\u0000');
const byKey = <T extends { key: string }>(rows: Iterable<T>) => [...rows].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
/** Gives each distinct dimension tuple of a day a small number, storing only the joined key. */
class Tuples {
  private ids = new Map<string, number>();
  keys: string[] = [];
  id(key: string) {
    let id = this.ids.get(key);
    if (id === undefined) { this.ids.set(key, id = this.keys.length); this.keys.push(key); }
    return id;
  }
  freeze() { this.ids.clear(); }
  clear() { this.ids.clear(); this.keys = []; }
}

/** Calls `handle` for every line of a work file, reading it in bounded pieces. */
async function eachLine(path: string, handle: (line: string) => void) {
  const decoder = new TextDecoder('utf-8');
  let rest = '', pieces = 0;
  for await (const chunk of createReadStream(path, { highWaterMark: 256 * 1024 })) {
    const text = rest + decoder.decode(chunk as Buffer, { stream: true });
    let from = 0;
    for (let at = text.indexOf('\n', from); at !== -1; at = text.indexOf('\n', from)) {
      if (at > from) handle(text.slice(from, at));
      from = at + 1;
    }
    rest = text.slice(from);
    // Each line parses into short-lived strings. Collecting every few megabytes keeps the
    // process near its live size on a busy day instead of growing by hundreds of megabytes.
    if (++pieces % 16 === 0) (globalThis as { Bun?: { gc(force: boolean): void } }).Bun?.gc(true);
  }
  rest += decoder.decode();
  if (rest) handle(rest);
}

/**
 * Reduces one day of events to its daily rows, with Umami's own definitions: a visit needs a
 * pageview; a bounce is a visit with one pageview and no custom event; visit time runs from its
 * first to its last event. A visit's source, entry page and device come from its first pageview.
 */
async function reduceDay(path: string, date: string, write: (dataset: Dataset, values: Record<string, string>) => Promise<void>) {
  const sessions = new Map<string, number>(), visits = new Map<string, Visit>();
  const sources = new Tuples(), paths = new Tuples(), locations = new Tuples(), deviceNames = new Tuples(), browserNames = new Tuples(), systemNames = new Tuples();
  const pages = new Map<string, { pageviews: number; visits: IdSet }>();
  const events = new Map<string, { events: number; visitors: IdSet }>();
  const visitSessions: number[] = [];
  await eachLine(path, line => {
    const record = JSON.parse(line) as EventRecord, at = record[0];
    let session = sessions.get(record[2]);
    if (session === undefined) sessions.set(record[2], session = sessions.size);
    let visit = visits.get(record[3]);
    if (!visit) { visits.set(record[3], visit = { index: visitSessions.length, min: at, max: at, pageviews: 0, custom: false, first: Infinity, last: -Infinity, entry: 0, exit: 0, source: 0, location: 0, device: 0, browser: 0, system: 0 }); visitSessions.push(session); }
    if (at < visit.min) visit.min = at;
    if (at > visit.max) visit.max = at;
    if (record[1] === 2) {
      visit.custom = true;
      const event = events.get(record[6]);
      if (!event) events.set(record[6], { events: 1, visitors: session });
      else { event.events++; event.visitors = addId(event.visitors, session); }
      return;
    }
    visit.pageviews++;
    // Equal timestamps keep file order: the first row is the entry, the last the exit.
    if (at < visit.first) {
      visit.first = at; visit.entry = paths.id(record[5]);
      visit.source = sources.id(`${record[7]}\0${record[8]}\0${record[9]}\0${record[10]}\0${record[11]}\0${record[12]}\0${record[13]}`);
      visit.location = locations.id(`${record[18]}\0${record[19]}\0${record[20]}`);
      visit.device = deviceNames.id(record[17]); visit.browser = browserNames.id(record[14]);
      visit.system = systemNames.id(`${record[15]}\0${record[16]}`);
    }
    if (at >= visit.last) { visit.last = at; visit.exit = paths.id(record[5]); }
    const key = groupKey([record[4], record[5]]);
    const page = pages.get(key);
    if (!page) pages.set(key, { pageviews: 1, visits: visit.index });
    else { page.pageviews++; page.visits = addId(page.visits, visit.index); }
  });
  // Release Pass-2 lookup maps immediately and pack active visits into compact typed arrays.
  sessions.clear();
  sources.freeze(); paths.freeze(); locations.freeze(); deviceNames.freeze(); browserNames.freeze(); systemNames.freeze();
  let activeCount = 0;
  for (const visit of visits.values()) if (visit.pageviews) activeCount++;
  const vSession = new Uint32Array(activeCount);
  const vDuration = new Uint32Array(activeCount);
  const vPageviews = new Uint32Array(activeCount);
  const vBounce = new Uint8Array(activeCount);
  const vEntry = new Uint32Array(activeCount);
  const vExit = new Uint32Array(activeCount);
  const vSource = new Uint32Array(activeCount);
  const vLocation = new Uint32Array(activeCount);
  const vDevice = new Uint32Array(activeCount);
  const vBrowser = new Uint32Array(activeCount);
  const vSystem = new Uint32Array(activeCount);
  let activeIndex = 0;
  for (const visit of visits.values()) {
    if (!visit.pageviews) continue;
    vSession[activeIndex] = visitSessions[visit.index]!;
    vDuration[activeIndex] = Math.floor((visit.max - visit.min) / 1000);
    vPageviews[activeIndex] = visit.pageviews;
    vBounce[activeIndex] = visit.pageviews === 1 && !visit.custom ? 1 : 0;
    vEntry[activeIndex] = visit.entry;
    vExit[activeIndex] = visit.exit;
    vSource[activeIndex] = visit.source;
    vLocation[activeIndex] = visit.location;
    vDevice[activeIndex] = visit.device;
    vBrowser[activeIndex] = visit.browser;
    vSystem[activeIndex] = visit.system;
    activeIndex++;
  }
  visits.clear();

  // Emit and release pages & custom events before allocating any visit-dimension grouping tables.
  for (const { key, page } of byKey([...pages].map(([key, page]) => ({ key, page })))) {
    const sep = key.indexOf('\u0000');
    const hostname = key.slice(0, sep), pagePath = key.slice(sep + 1);
    let visitorCount = 1, visitCount = 1;
    if (typeof page.visits !== 'number') {
      visitCount = page.visits.size;
      const visitors = new Set<number>();
      for (const visit of page.visits) visitors.add(visitSessions[visit]!);
      visitorCount = visitors.size;
    }
    await write('imported_pages', { date, hostname, page: pagePath, visitors: String(visitorCount), visits: String(visitCount), pageviews: String(page.pageviews) });
  }
  pages.clear();
  visitSessions.length = 0;

  for (const { key, event } of byKey([...events].map(([key, event]) => ({ key, event })))) {
    await write('imported_custom_events', { date, name: key, visitors: String(countIds(event.visitors)), events: String(event.events) });
  }
  events.clear();

  // Emit each visit-dimension dataset one at a time so only one grouping table is live in heap.
  const metrics = (group: Group) => ({ date, visitors: String(countIds(group.visitors)), visits: String(group.visits), visit_duration: String(group.duration), bounces: String(group.bounces), pageviews: String(group.pageviews) });
  if (activeCount > 0) {
    let visitors: IdSet = vSession[0]!, duration = 0, bounces = 0, pageviews = 0;
    for (let i = 0; i < activeCount; i++) {
      visitors = addId(visitors, vSession[i]!);
      duration += vDuration[i]!;
      bounces += vBounce[i]!;
      pageviews += vPageviews[i]!;
    }
    await write('imported_visitors', { date, visitors: String(countIds(visitors)), visits: String(activeCount), visit_duration: String(duration), bounces: String(bounces), pageviews: String(pageviews) });
  }
  const emitDimension = async (
    col: Uint32Array,
    tuples: Tuples,
    dataset: Dataset,
    row: (key: string, group: Group) => Record<string, string>,
    release = true,
  ) => {
    const table = new Map<number, Group>();
    for (let i = 0; i < activeCount; i++) {
      const id = col[i]!, session = vSession[i]!, duration = vDuration[i]!, bounce = vBounce[i]!, pageviews = vPageviews[i]!;
      const group = table.get(id);
      if (!group) table.set(id, { visitors: session, visits: 1, duration, bounces: bounce, pageviews });
      else {
        group.visitors = addId(group.visitors, session);
        group.visits++;
        group.duration += duration;
        group.bounces += bounce;
        group.pageviews += pageviews;
      }
    }
    for (const { id, group } of byKey([...table].map(([id, group]) => ({ key: tuples.keys[id]!, id, group })))) {
      await write(dataset, row(tuples.keys[id]!, group));
    }
    if (release) tuples.clear();
  };
  await emitDimension(vSource, sources, 'imported_sources', (key, group) => {
    const p = key.split('\u0000');
    return { ...metrics(group), source: p[0]!, referrer: p[1]!, utm_source: p[2]!, utm_medium: p[3]!, utm_campaign: p[4]!, utm_content: p[5]!, utm_term: p[6]! };
  });
  await emitDimension(vEntry, paths, 'imported_entry_pages', (key, group) => ({ ...metrics(group), entry_page: key, entrances: String(group.visits) }), false);
  await emitDimension(vExit, paths, 'imported_exit_pages', (key, group) => ({ ...metrics(group), exit_page: key, exits: String(group.visits) }));
  await emitDimension(vLocation, locations, 'imported_locations', (key, group) => {
    const p = key.split('\u0000');
    return { ...metrics(group), country: p[0]!, region: p[1]!, city_name: p[2]! };
  });
  await emitDimension(vDevice, deviceNames, 'imported_devices', (key, group) => ({ ...metrics(group), device: key }));
  await emitDimension(vBrowser, browserNames, 'imported_browsers', (key, group) => ({ ...metrics(group), browser: key }));
  await emitDimension(vSystem, systemNames, 'imported_operating_systems', (key, group) => {
    const p = key.split('\u0000');
    return { ...metrics(group), operating_system: p[0]!, operating_system_version: p[1]! };
  });
}
