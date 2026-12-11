import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { readUmamiBundle, umamiBrowser, umamiDevice, umamiSystem, umamiTime, type UmamiOptions } from './umami';
import type { ImportChunk, ImportRow } from './schema';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'evumi-umami-')); dirs.push(dir); return dir; };
const upload = (name: string, content: string | Buffer) => { const path = join(temp(), 'source.bin'); writeFileSync(path, content); return { filename: name, path }; };

// Column order of Umami Cloud's ClickHouse `website_event` table, which its data export writes.
const cloudColumns = ['website_id', 'session_id', 'visit_id', 'event_id', 'hostname', 'browser', 'os', 'device', 'screen', 'language', 'country', 'region', 'city',
  'url_path', 'url_query', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'referrer_path', 'referrer_query', 'referrer_domain', 'page_title',
  'gclid', 'fbclid', 'msclkid', 'ttclid', 'li_fat_id', 'twclid', 'lcp', 'inp', 'cls', 'fcp', 'ttfb', 'event_type', 'event_name', 'tag', 'distinct_id', 'created_at', 'job_id'];
// Columns of the documented self-hosted query (website_event joined with session).
const selfHostedColumns = ['website_id', 'session_id', 'visit_id', 'hostname', 'browser', 'os', 'device', 'country', 'region', 'city', 'url_path', 'url_query',
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'referrer_path', 'referrer_domain', 'event_type', 'event_name', 'created_at'];
const website = '11111111-1111-4111-8111-111111111111';
const id = (letter: string) => `${letter.repeat(8)}-${letter.repeat(4)}-4${letter.repeat(3)}-8${letter.repeat(3)}-${letter.repeat(12)}`;
const cell = (value: unknown) => { const v = value == null ? '' : String(value); return /[",\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v; };
const csv = (columns: string[], rows: Record<string, unknown>[]) => [columns.join(','), ...rows.map(r => columns.map(c => cell(r[c])).join(','))].join('\n') + '\n';
const mac = { browser: 'chrome', os: 'Mac OS', device: 'laptop', country: 'US', region: 'US-CA', city: 'San Francisco' };
const phone = { browser: 'ios', os: 'iOS', device: 'mobile', country: 'DE', region: '', city: '' };
const view = (session: string, visit: string, created_at: string, url_path: string, extra: Record<string, unknown> = {}) =>
  ({ website_id: website, session_id: id(session), visit_id: id(visit), event_id: crypto.randomUUID(), hostname: 'www.example.com', event_type: 1, url_path, created_at, ...extra });
const event = (session: string, visit: string, created_at: string, event_name: string, extra: Record<string, unknown> = {}) =>
  ({ ...view(session, visit, created_at, '/', extra), event_type: 2, event_name });
const story = [
  view('a', '1', '2024-03-01 10:00:00', '/', { ...mac, referrer_domain: 'www.google.com', referrer_path: '/search' }),
  view('a', '1', '2024-03-01 10:05:00', '/pricing', { ...mac, referrer_domain: 'example.com', referrer_path: '/' }),
  event('a', '1', '2024-03-01 10:06:00', 'Signup', mac),
  view('b', '2', '2024-03-01 11:00:00', '/blog%20post', { ...phone, url_query: 'utm_source=newsletter&utm_medium=email' }),
  view('b', '3', '2024-03-01 15:00:00', '/', phone),
  event('b', '3', '2024-03-01 15:00:30', 'Download', phone),
  event('c', '4', '2024-03-01 12:00:00', 'Signup', mac),
  { ...view('a', '1', '2024-03-01 10:00:01', '/', mac), event_type: 5, lcp: '1200.0' },
  view('a', '5', '2024-03-02 09:00:00', '/', mac),
];

type Collected = Record<string, ImportRow[]>;
async function run(sources: { filename: string; path: string }[], options: Partial<UmamiOptions> = {}, limits = {}) {
  const chunks: ImportChunk[] = [], workDir = join(temp(), 'work');
  const result = await readUmamiBundle(sources, { timezone: 'UTC', workDir, now: Date.UTC(2024, 5, 1), ...options }, async chunk => { chunks.push(structuredClone(chunk)); }, limits);
  const rows: Collected = {};
  for (const chunk of chunks) (rows[chunk.file.dataset] ??= []).push(...chunk.rows);
  return { ...result, rows, chunks, workDir };
}
const pick = (rows: ImportRow[] | undefined, date: string, where: Record<string, string> = {}) =>
  (rows || []).filter(r => r.date === date && Object.entries(where).every(([k, v]) => r[k] === v));

test('a Cloud-shaped event export becomes the ten daily datasets with Umami visit, bounce and duration rules', async () => {
  const { files, rows, details, workDir } = await run([upload('umami-export.csv', csv(cloudColumns, story))]);
  expect(files.map(f => f.dataset).sort()).toEqual(['imported_browsers', 'imported_custom_events', 'imported_devices', 'imported_entry_pages', 'imported_exit_pages', 'imported_locations', 'imported_operating_systems', 'imported_pages', 'imported_sources', 'imported_visitors']);
  expect(files.every(f => f.startDate === '2024-03-01' && f.endDate === '2024-03-02' && f.filename.endsWith('_20240301_20240302.csv'))).toBe(true);
  // A visit needs a pageview: session c only fired an event. Visit 2 is the only bounce.
  expect(pick(rows.imported_visitors, '2024-03-01')).toEqual([{ date: '2024-03-01', visitors: '2', visits: '3', visit_duration: '390', bounces: '1', pageviews: '4' }]);
  expect(pick(rows.imported_visitors, '2024-03-02')[0]).toMatchObject({ visitors: '1', visits: '1', pageviews: '1', bounces: '1', visit_duration: '0' });
  expect(files.find(f => f.dataset === 'imported_visitors')!.totals).toEqual({ visitors: '3', visits: '4', visit_duration: '390', bounces: '2', pageviews: '5' });
  // The source of a visit is its first pageview: an external referrer, a campaign tag, or nothing.
  expect(pick(rows.imported_sources, '2024-03-01', { source: 'google.com' })[0]).toMatchObject({ referrer: 'google.com/search', visitors: '1', visits: '1', pageviews: '2', bounces: '0', visit_duration: '360' });
  expect(pick(rows.imported_sources, '2024-03-01', { source: 'newsletter' })[0]).toMatchObject({ utm_source: 'newsletter', utm_medium: 'email', referrer: '', bounces: '1' });
  expect(pick(rows.imported_sources, '2024-03-01', { source: '' })[0]).toMatchObject({ visits: '1', visit_duration: '30', bounces: '0' });
  expect(pick(rows.imported_pages, '2024-03-01', { page: '/' })[0]).toMatchObject({ hostname: 'example.com', visitors: '2', visits: '2', pageviews: '2' });
  expect(pick(rows.imported_pages, '2024-03-01', { page: '/blog post' })).toHaveLength(1);
  expect(pick(rows.imported_entry_pages, '2024-03-01', { entry_page: '/' })[0]).toMatchObject({ entrances: '2', visitors: '2' });
  expect(pick(rows.imported_exit_pages, '2024-03-01', { exit_page: '/pricing' })[0]).toMatchObject({ exits: '1', pageviews: '2' });
  expect(pick(rows.imported_custom_events, '2024-03-01', { name: 'Signup' })[0]).toMatchObject({ events: '2', visitors: '2' });
  expect(pick(rows.imported_custom_events, '2024-03-01', { name: 'Download' })[0]).toMatchObject({ events: '1', visitors: '1' });
  expect(pick(rows.imported_devices, '2024-03-01').map(r => [r.device, r.visits])).toEqual([['Desktop', '1'], ['Mobile', '2']]);
  expect(pick(rows.imported_browsers, '2024-03-01').map(r => [r.browser, r.visitors])).toEqual([['Chrome', '1'], ['Safari', '1']]);
  expect(pick(rows.imported_operating_systems, '2024-03-01').map(r => r.operating_system)).toEqual(['iOS', 'macOS']);
  expect(pick(rows.imported_locations, '2024-03-01', { country: 'US' })[0]).toMatchObject({ region: 'US-CA', city_name: 'San Francisco' });
  // Columns Umami cannot supply are absent, so those metrics stay unavailable instead of zero.
  expect(files.find(f => f.dataset === 'imported_pages')!.totals.total_time_on_page).toBeNull();
  expect(files.find(f => f.dataset === 'imported_sources')!.columns).not.toContain('channel');
  expect(details).toMatchObject({ websiteId: website, visitKey: 'visit_id', ignoredFiles: [], missingColumns: [],
    range: { startDate: '2024-03-01', endDate: '2024-03-02', collectedFrom: null },
    rows: { read: 9, pageviews: 5, events: 3, skipped: { invalid: 0, otherEventTypes: 1, outsideRequestedRange: 0, collectedData: 0, unfinishedDay: 0 } } });
  expect(existsSync(workDir)).toBe(false);
});

test('the self-hosted query shape, gzip and a ZIP with other tables give the same rows', async () => {
  const body = csv(selfHostedColumns, story.filter(r => r.event_type !== 5).map(r => ({ ...r, created_at: r.created_at.replace(' ', 'T') + '.123+00' })));
  const plain = await run([upload('umami.csv', body)]);
  const gzip = await run([upload('umami.csv.gz', gzipSync(body))]);
  const upperGzip = await run([upload('UMAMI.CSV.GZ', gzipSync(body))]);
  const archive = await run([upload('export.zip', zip([{ name: 'export/event_data.csv', data: 'website_event_id,data_key,string_value\nx,plan,pro\n' }, { name: 'export/website_event.csv', data: body }]))]);
  expect(plain.files.find(f => f.dataset === 'imported_visitors')!.totals).toEqual({ visitors: '3', visits: '4', visit_duration: '390', bounces: '2', pageviews: '5' });
  expect(gzip.sha256).toBe(plain.sha256);
  expect(upperGzip.sha256).toBe(plain.sha256);
  expect(archive.sha256).toBe(plain.sha256);
  expect(archive.details.ignoredFiles).toEqual(['event_data.csv']);
  expect(archive.details.rows.read).toBe(8);
});

test('percent-encoded null bytes (%00) in paths and query parameters are stripped after decoding', async () => {
  const rows = [
    view('a', '1', '2024-03-01 10:00:00', '/blog%00post', {
      ...mac,
      url_query: 'utm_source=news%00letter&utm_medium=em%00ail&utm_campaign=c%001',
    }),
    view('b', '2', '2024-03-01 11:00:00', '/%00', {
      ...phone,
      url_query: 'source=ref%00x',
    }),
  ];
  const { rows: out } = await run([upload('nulls.csv', csv(cloudColumns, rows))]);
  expect(pick(out.imported_pages, '2024-03-01', { page: '/blogpost' })).toHaveLength(1);
  expect(pick(out.imported_pages, '2024-03-01', { page: '/' })).toHaveLength(1);
  expect(pick(out.imported_sources, '2024-03-01', { source: 'newsletter' })[0]).toMatchObject({
    utm_source: 'newsletter',
    utm_medium: 'email',
    utm_campaign: 'c1',
  });
  expect(pick(out.imported_sources, '2024-03-01', { source: 'refx' })).toHaveLength(1);
});

test('the fully quoted output of the documented MySQL query reads the same, including quotes, commas and newlines in values', async () => {
  const quoted = (value: unknown) => `"${String(value ?? '').replaceAll('"', '""')}"`;
  const text = new Set(selfHostedColumns.filter(c => !['website_id', 'session_id', 'visit_id', 'event_type', 'created_at'].includes(c)));
  const rows = [view('a', '1', '2024-03-01 10:00:00', '/say "hi", twice', { ...mac, referrer_domain: 'news.ycombinator.com' }), event('a', '1', '2024-03-01 10:01:00', 'Sign\nup', mac)];
  const body = [selfHostedColumns.join(','), ...rows.map(r => selfHostedColumns.map(c => text.has(c) ? quoted((r as Record<string, unknown>)[c]) : (r as Record<string, unknown>)[c]).join(','))].join('\n') + '\n';
  const { rows: out, details } = await run([upload('umami-events.csv', body)]);
  expect(out.imported_pages![0]).toMatchObject({ page: '/say "hi", twice', pageviews: '1' });
  expect(out.imported_custom_events![0]).toMatchObject({ name: 'Sign\nup', events: '1' });
  expect(out.imported_sources![0]!.source).toBe('news.ycombinator.com');
  expect(details.rows).toMatchObject({ read: 2, pageviews: 1, events: 1 });
});

test('days follow the import timezone, and a missing visit_id falls back to session and hour', async () => {
  const columns = selfHostedColumns.filter(c => c !== 'visit_id' && c !== 'hostname');
  const rows = [view('a', '1', '2024-03-01 15:30:00', '/'), view('a', '1', '2024-03-01 15:40:00', '/two'), view('a', '1', '2024-03-01 16:10:00', '/three', { referrer_domain: 'example.com' })];
  const { rows: out, details } = await run([upload('umami.csv', csv(columns, rows))], { timezone: 'Asia/Shanghai', hostnames: ['example.com'] });
  // 16:10 UTC is 00:10 the next day in Shanghai, and a new clock hour is a new visit without visit_id.
  expect(out.imported_visitors!.map(r => [r.date, r.visits, r.pageviews])).toEqual([['2024-03-01', '1', '2'], ['2024-03-02', '1', '1']]);
  expect(out.imported_sources!.every(r => r.source === '')).toBe(true);
  expect(details.visitKey).toBe('session_hour');
  expect(details.missingColumns).toContain('hostname');
});

test('the range stops at requested dates, the unfinished day and the first collected event', async () => {
  const rows = ['01', '02', '03', '04', '05'].map((d, i) => view('a', String(i + 1), `2024-03-${d} 12:00:00`, '/'));
  const source = () => [upload('umami.csv', csv(cloudColumns, rows))];
  const requested = await run(source(), { startDate: '2024-03-02', endDate: '2024-03-04' });
  expect(requested.details.range).toMatchObject({ startDate: '2024-03-02', endDate: '2024-03-04', requestedStart: '2024-03-02', requestedEnd: '2024-03-04' });
  expect(requested.details.rows.skipped.outsideRequestedRange).toBe(2);
  const unfinished = await run(source(), { now: Date.UTC(2024, 2, 5, 13) });
  expect(unfinished.details.range.endDate).toBe('2024-03-04');
  expect(unfinished.details.rows.skipped.unfinishedDay).toBe(1);
  let asked: number[] = [];
  const collected = await run(source(), { firstEventAt: async (from, to) => { asked = [from, to]; return Date.UTC(2024, 2, 4, 8); } });
  expect(asked).toEqual([Date.UTC(2024, 2, 1), Date.UTC(2024, 2, 6)]);
  expect(collected.details.range).toMatchObject({ startDate: '2024-03-01', endDate: '2024-03-03', collectedFrom: '2024-03-04' });
  expect(collected.details.rows).toMatchObject({ pageviews: 3, skipped: { collectedData: 2 } });
  expect(collected.files.every(f => f.endDate === '2024-03-03')).toBe(true);
  await expect(run(source(), { firstEventAt: async () => Date.UTC(2024, 2, 1, 1) })).rejects.toThrow('already has collected data from 2024-03-01');
  await expect(run(source(), { startDate: '2025-01-01' })).rejects.toThrow('no pageviews or events in the import range');
  await expect(run(source(), { startDate: '2024-03-04', endDate: '2024-03-02' })).rejects.toThrow('Invalid import date range');
});

test('output is deterministic, chunked within the staging limits and never repeats an offset', async () => {
  const rows = Array.from({ length: 1500 }, (_, i) => view(String.fromCharCode(97 + (i % 6)), String(i % 9), `2024-03-01 10:${String(i % 60).padStart(2, '0')}:00`, `/page-${i}`));
  const first = await run([upload('umami.csv', csv(cloudColumns, rows))]), second = await run([upload('umami.csv', csv(cloudColumns, rows))]);
  expect(second.sha256).toBe(first.sha256);
  const pages = first.chunks.filter(c => c.file.dataset === 'imported_pages');
  expect(pages.map(c => c.offset)).toEqual([0, 512, 1024]);
  expect(pages.every(c => c.rows.length <= 512 && Buffer.byteLength(JSON.stringify(c)) < 1024 * 1024)).toBe(true);
  expect(first.files.find(f => f.dataset === 'imported_pages')!.rows).toBe(1500);
});

test('malformed and hostile uploads are rejected without echoing row contents', async () => {
  const good = csv(cloudColumns, story), reject = (source: { filename: string; path: string }, limits = {}, options: Partial<UmamiOptions> = {}) => run([source], options, limits);
  await expect(reject(upload('pages.csv', 'x,y\n/secret-path,1\n'))).rejects.toThrow('Not an Umami event export');
  await expect(reject(upload('download.zip', zip([{ name: 'pages.csv', data: 'x,y\n/,1\n' }])))).rejects.toThrow('No Umami event export found');
  await expect(reject(upload('umami.json', '{}'))).rejects.toThrow('.csv or .csv.gz');
  await expect(reject(upload('export.zip', zip([{ name: 'events.csv.gz', data: 'x' }])))).rejects.toThrow('.csv or .csv.gz');
  await expect(reject(upload('export.zip', zip([{ name: '../events.csv', data: good }])))).rejects.toThrow('Invalid ZIP archive');
  await expect(reject(upload('export.zip', zip([{ name: 'events.csv', data: good, crc: 1 }])))).rejects.toThrow('checksum mismatch');
  await expect(reject(upload('export.zip', zip([{ name: 'a/events.csv', data: good }, { name: 'b/events.csv', data: good }])))).rejects.toThrow('Duplicate filename');
  await expect(reject(upload('umami.csv', csv(cloudColumns, [...story, { ...story[0], website_id: id('9') }])))).rejects.toThrow('more than one website');
  await expect(reject(upload('umami.csv', csv([...cloudColumns, 'session_id'], story)))).rejects.toThrow('duplicate columns');
  await expect(reject(upload('umami.csv', Buffer.concat([Buffer.from(good), Buffer.from([0xff, 0xfe, 0x0a])])))).rejects.toThrow(/^Invalid CSV near record \d+$/);
  await expect(reject(upload('umami.csv', csv(cloudColumns, [{ ...story[0], url_path: '/secret-' + 'x'.repeat(70000) }])))).rejects.toThrow(/^Invalid CSV near record 1$/);
  await expect(reject(upload('umami.csv', good), { rows: 3 })).rejects.toThrow('event row limit');
  await expect(reject(upload('umami.csv', good), { bytes: 100 })).rejects.toThrow('uncompressed byte limit');
  await expect(reject(upload('umami.csv', good), { dayEvents: 2 })).rejects.toThrow('more than 2 events on 2024-03-01');
  await expect(reject(upload('umami.csv', good), { outputRows: 5 })).rejects.toThrow('Import row limit reached');
  // A few bad rows are skipped and counted; a file that is mostly bad is not an export.
  const broken = [...story, { ...story[0], created_at: 'yesterday' }, { ...story[0], session_id: '' }, { ...story[0], event_type: 'pageview' }];
  expect((await reject(upload('umami.csv', csv(cloudColumns, broken)))).details.rows.skipped.invalid).toBe(3);
  await expect(reject(upload('umami.csv', csv(cloudColumns, broken)), { invalidRows: 1, invalidRatio: 0.1 })).rejects.toThrow('3 malformed rows');
});

test('the work directory is removed when an import fails midway', async () => {
  const workDir = join(temp(), 'work');
  await expect(readUmamiBundle([upload('umami.csv', csv(cloudColumns, story))], { timezone: 'UTC', workDir, now: Date.UTC(2024, 5, 1) }, async () => { throw new Error('store unavailable'); })).rejects.toThrow('store unavailable');
  expect(existsSync(workDir)).toBe(false);
});

test('Umami codes map to the names Evumi reports', () => {
  expect(['chrome', 'crios', 'ios', 'fxios', 'edge-chromium', 'samsung', 'chromium-webview', 'yandexbrowser', 'brave'].map(umamiBrowser)).toEqual(['Chrome', 'Chrome', 'Safari', 'Firefox', 'Edge', 'Samsung Internet', 'Mobile App', 'Yandex', 'brave']);
  expect(['Windows 10', 'Windows 8.1', 'Windows Server 2003', 'Windows Mobile', 'Mac OS', 'Android OS', 'Chrome OS', 'Linux', 'iOS', 'BeOS'].map(umamiSystem))
    .toEqual([['Windows', '10'], ['Windows', '8.1'], ['Windows', 'Server 2003'], ['Windows Mobile', ''], ['macOS', ''], ['Android', ''], ['Chrome OS', ''], ['Linux', ''], ['iOS', ''], ['BeOS', '']]);
  expect(['desktop', 'laptop', 'mobile', 'tablet', 'smarttv', ''].map(umamiDevice)).toEqual(['Desktop', 'Desktop', 'Mobile', 'Tablet', 'Smarttv', '']);
  const at = Date.UTC(2024, 4, 1, 10, 20, 30);
  expect(['2024-05-01 10:20:30', '2024-05-01T10:20:30Z', '2024-05-01 10:20:30.5+00', '2024-05-01 12:20:30+02', '2024-05-01 04:50:30-05:30', '2024-05-01 10:20:30 UTC'].map(umamiTime))
    .toEqual([at, at, at + 500, at, at, at]);
  expect(['2024-02-31 10:00:00', '2024-05-01', '1714558830', '2024-05-01 25:00:00', ''].map(umamiTime).every(Number.isNaN)).toBe(true);
});

// Minimal stored ZIP fixture with an independent CRC, including intentionally corrupt metadata.
function zip(members: { name: string; data: string; crc?: number }[]) {
  const locals: Buffer[] = [], central: Buffer[] = []; let offset = 0;
  for (const member of members) {
    const name = Buffer.from(member.name), data = Buffer.from(member.data); let crc = 0xffffffff;
    for (const byte of data) { crc ^= byte; for (let i = 0; i < 8; i++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1; }
    crc = member.crc ?? ((crc ^ 0xffffffff) >>> 0);
    const head = Buffer.alloc(30); head.writeUInt32LE(0x04034b50); head.writeUInt16LE(20, 4);
    head.writeUInt32LE(crc, 14); head.writeUInt32LE(data.length, 18); head.writeUInt32LE(data.length, 22); head.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50); c.writeUInt16LE(0x0314, 4); c.writeUInt16LE(20, 6);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE((0x81a4 << 16) >>> 0, 38); c.writeUInt32LE(offset, 42);
    locals.push(head, name, data); central.push(c, name); offset += head.length + name.length + data.length;
  }
  const dir = Buffer.concat(central), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(members.length, 8); end.writeUInt16LE(members.length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}
