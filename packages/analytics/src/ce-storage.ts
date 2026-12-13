import type { DuckDBConnection, DuckDBValue } from '@duckdb/node-api';
import { HttpError } from '@evumi/shared';
import { schemas, metricColumns, normalizeRow, day, validSpec, type ImportSpec, type Dataset } from '@evumi/imports';
import { canonical, sha, uint64, ceReceiptId, type CeManifest, type CeConfig, type CeFile } from '@evumi/imports/ce';
import { checkpointCatalog } from './checkpoint';

export type CeTargetSpec = ImportSpec & { sourceSiteId: string; start: number; end: number };
type Row = Record<string, any>;
type RecordRow = Record<string, unknown>;
type StagingHeader = { manifest: CeManifest; checksum: string };
type HistorySource = { sourceIds: string[]; id: string; source: string; status: string; start: string | null; end: string | null };
const rawTables = ['events_v2', 'sessions_v2'];
const sqlType = { date: 'DATE', string: 'VARCHAR', u32: 'UINTEGER', u64: 'UBIGINT' };
const timestamp = (v: unknown) => Date.parse(String(v).replace(' ', 'T') + 'Z');
const text = (r: RecordRow, key: string) => typeof r[key] === 'string' ? r[key] as string : '';
const clean = (r: RecordRow, key: string) => text(r, key).replace(/\0+$/, '');
const identity = (m: CeManifest, spec: CeTargetSpec, kind: string, value: string) => 'ce_' + sha(canonical([spec.siteId, m.snapshotId, m.sourceFingerprint, spec.sourceSiteId, kind, value]));
const jsonField = (key: string, alias = 'r') => `json_extract_string(${alias}.normalized,'/${key}')`;

/** A multi-site package may span teams. Never retain another mapped site's private configuration here. */
function scopedConfig(config: CeConfig, siteId: string): CeConfig {
  const site = config.tables.sites!.find(s => s.id === siteId)!, teamId = site.team_id;
  const guests = (config.tables.guest_memberships || []).filter(r => r.site_id === siteId);
  const members = (config.tables.team_memberships || []).filter(r => r.team_id === teamId && (r.role !== 'guest' || guests.some(g => g.team_membership_id === r.id)));
  const guestInvites = (config.tables.guest_invitations || []).filter(r => r.site_id === siteId);
  const invitations = (config.tables.team_invitations || []).filter(r => r.team_id === teamId && (r.role !== 'guest' || guestInvites.some(g => g.team_invitation_id === r.id)));
  const tables: CeConfig['tables'] = {};
  for (const [table, rows] of Object.entries(config.tables)) {
    tables[table] = table === 'sites' ? [site] : table === 'teams' ? rows.filter(r => r.id === teamId)
      : table === 'team_memberships' ? members : table === 'guest_memberships' ? guests.filter(g => members.some(m => m.id === g.team_membership_id))
      : table === 'users' ? rows.filter(r => members.some(m => m.user_id === r.id)) : table === 'team_invitations' ? invitations
      : table === 'guest_invitations' ? guestInvites.filter(g => invitations.some(i => i.id === g.team_invitation_id))
      : table === 'api_keys' ? rows.filter(r => r.team_id === teamId && (!r.user_id || members.some(m => m.user_id === r.user_id)))
      : rows.filter(r => r.site_id === siteId);
  }
  return { ...config, tables };
}

export function validCeTarget(input: CeTargetSpec): CeTargetSpec {
  const spec = validSpec({ ...input, source: 'plausible-ce' });
  uint64(input.sourceSiteId);
  if (!Number.isSafeInteger(input.start) || !Number.isSafeInteger(input.end) || input.start < 0 || input.start >= input.end || input.end > Date.now()) throw new HttpError(422, 'CE cutover must be a completed half-open UTC range');
  return { ...spec, sourceSiteId: input.sourceSiteId, start: input.start, end: input.end };
}
export async function createCeTables(c: DuckDBConnection, db: string) {
  await c.run(`
    CREATE TABLE IF NOT EXISTS ${db}.ce_manifests (id VARCHAR PRIMARY KEY,site_id VARCHAR,sha256 VARCHAR,spec JSON,manifest JSON,config JSON,state VARCHAR,summary JSON,error VARCHAR,created_at BIGINT,published_at BIGINT);
    CREATE TABLE IF NOT EXISTS ${db}.ce_files (import_id VARCHAR,filename VARCHAR,staged_rows BIGINT DEFAULT 0,sealed BOOLEAN DEFAULT false,PRIMARY KEY(import_id,filename));
    CREATE TABLE IF NOT EXISTS ${db}.ce_chunks (import_id VARCHAR,filename VARCHAR,row_offset BIGINT,sha256 VARCHAR,row_count INTEGER,PRIMARY KEY(import_id,filename,row_offset));
    CREATE TABLE IF NOT EXISTS ${db}.ce_records (import_id VARCHAR,filename VARCHAR,row_index BIGINT,receipt_id VARCHAR,source_table VARCHAR,source_id VARCHAR,session_id VARCHAR,visitor_id VARCHAR,event_at BIGINT,normalized JSON,original JSON,PRIMARY KEY(import_id,filename,row_index));
    CREATE INDEX IF NOT EXISTS ce_records_session ON ${db}.ce_records(import_id,source_table,session_id);
    ALTER TABLE ${db}.import_manifests ADD COLUMN IF NOT EXISTS ce_parent_id VARCHAR;
    ALTER TABLE ${db}.sessions ADD COLUMN IF NOT EXISTS import_id VARCHAR;
    ALTER TABLE ${db}.events ADD COLUMN IF NOT EXISTS interactive_known BOOLEAN DEFAULT true;
    ALTER TABLE ${db}.events ADD COLUMN IF NOT EXISTS browser_version VARCHAR DEFAULT '';
    ALTER TABLE ${db}.events ADD COLUMN IF NOT EXISTS os_version VARCHAR DEFAULT '';
    ALTER TABLE ${db}.events ADD COLUMN IF NOT EXISTS region2 VARCHAR DEFAULT '';
    ALTER TABLE ${db}.events ADD COLUMN IF NOT EXISTS city_geoname_id UINTEGER;
    ALTER TABLE ${db}.events ADD COLUMN IF NOT EXISTS acquisition_channel VARCHAR;
    ALTER TABLE ${db}.events ADD COLUMN IF NOT EXISTS revenue_reporting_amount DECIMAL(18,3);
    ALTER TABLE ${db}.events ADD COLUMN IF NOT EXISTS revenue_reporting_currency VARCHAR;
    INSERT INTO ${db}.schema_migrations VALUES (5) ON CONFLICT DO NOTHING;
  `);
}

/** Trusted owner-process storage. Every call uses AnalyticsStore's one connection and serial gate. */
export class CeStorage {
  constructor(private c: DuckDBConnection, private db: string, private beforeCheckpoint?: () => void, private readDb = db) {}
  private async rows(sql: string, args: DuckDBValue[] = []): Promise<Row[]> { return (await this.c.runAndReadAll(sql, args)).getRowObjectsJson() as Row[]; }
  private async transaction<T>(fn: () => Promise<T>) {
    await this.c.run('BEGIN');
    try { const result = await fn(); await this.c.run('COMMIT'); return result; }
    catch (error) { await this.c.run('ROLLBACK').catch(() => {}); throw error; }
  }
  private async manifest(site: string, id: string) {
    const m = (await this.rows(`SELECT * FROM ${this.db}.ce_manifests WHERE id=? AND site_id=?`, [id, site]))[0];
    if (!m) throw new HttpError(404, 'CE import not found');
    for (const k of ['spec', 'manifest', 'config', 'summary']) if (typeof m[k] === 'string') m[k] = JSON.parse(m[k]);
    return m as Row & { spec: CeTargetSpec; manifest: CeManifest; config: CeConfig };
  }
  private async stagingManifest(site: string, id: string, header?: StagingHeader) {
    if (!header) return this.manifest(site, id);
    // The immutable package was already checked by begin(). Keep each chunk's
    // state check fresh without decoding the entire multi-year manifest again.
    const m = (await this.rows(`SELECT id,site_id,sha256,spec,state FROM ${this.db}.ce_manifests WHERE id=? AND site_id=?`, [id, site]))[0];
    if (!m) throw new HttpError(404, 'CE import not found');
    if (m.sha256 !== header.checksum) throw new HttpError(409, 'CE source changed during staging');
    return { ...m, spec: JSON.parse(m.spec) as CeTargetSpec, manifest: header.manifest } as Row & { spec: CeTargetSpec; manifest: CeManifest };
  }
  async list(site: string) {
    const rows = await this.rows(`SELECT id,state,summary,error FROM ${this.db}.ce_manifests WHERE site_id=? ORDER BY created_at DESC LIMIT 100`, [site]);
    return rows.map(r => ({ ...r, summary: typeof r.summary === 'string' ? JSON.parse(r.summary) : r.summary }));
  }
  async configuration(siteId: string, id: string) {
    const m = await this.manifest(siteId, id);
    if (!['ready', 'published'].includes(m.state)) throw new HttpError(409, 'CE configuration is not ready');
    return { sourceSiteId: m.spec.sourceSiteId, checksum: m.sha256, config: m.config };
  }
  async begin(spec: CeTargetSpec, manifest: CeManifest, config: CeConfig, checksum: string) {
    if (!manifest.siteIds.includes(spec.sourceSiteId) || config.tables.sites?.find(s => s.id === spec.sourceSiteId)?.timezone !== spec.timezone) throw new HttpError(422, 'CE source site or timezone does not match the target mapping');
    const old = (await this.rows(`SELECT * FROM ${this.db}.ce_manifests WHERE id=?`, [spec.id]))[0];
    if (old) {
      if (old.site_id !== spec.siteId || old.sha256 !== checksum || canonical(typeof old.spec === 'string' ? JSON.parse(old.spec) : old.spec) !== canonical(spec)) throw new HttpError(409, 'CE import identity or snapshot changed');
      if (old.state === 'revoked') throw new HttpError(409, 'Revoked CE import requires a new run');
      if (old.state === 'failed') await this.c.run(`UPDATE ${this.db}.ce_manifests SET state='staging',error=NULL WHERE id=?`, [spec.id]);
    } else await this.c.run(`INSERT INTO ${this.db}.ce_manifests(id,site_id,sha256,spec,manifest,config,state,created_at) VALUES (?,?,?,?,?,?,'staging',?)`, [spec.id, spec.siteId, checksum, canonical(spec), canonical(manifest), canonical(scopedConfig(config, spec.sourceSiteId)), BigInt(Date.now())]);
    return this.manifest(spec.siteId, spec.id);
  }
  private normalize(m: CeManifest, spec: CeTargetSpec, file: CeFile, row: RecordRow) {
    if (!rawTables.includes(file.table)) {
      const dataset = file.table as Dataset, columns = Object.keys(schemas[dataset]).filter(k => Object.hasOwn(row, k));
      const raw = Object.fromEntries(columns.map(k => [k, k === 'country' ? clean(row, k) : row[k]]));
      return normalizeRow({ dataset, filename: file.filename, startDate: file.day, endDate: file.day, columns }, raw);
    }
    const at = timestamp(row.timestamp), session = identity(m, spec, 'session', text(row, 'session_id')), visitor = identity(m, spec, 'visitor', text(row, 'user_id'));
    if (at < spec.start || at >= spec.end || (file.table === 'sessions_v2' && timestamp(row.start) < spec.start)) throw new HttpError(422, 'CE event or whole session is outside the declared cutover range');
    if (file.table === 'sessions_v2') {
      if (!['0', '1'].includes(text(row, 'is_bounce')) || Number(row.duration) * 1000 !== at - timestamp(row.start)) throw new HttpError(422, 'CE session duration or bounce flag is inconsistent');
      return { id: session, visitor_id: visitor, latest_visitor_id: visitor, started_at: timestamp(row.start), last_at: at, last_behavior_at: at, pageviews: row.pageviews, events: row.events, is_bounce: row.is_bounce === '1', entry_page: text(row, 'entry_page'), exit_page: text(row, 'exit_page'), source: text(row, 'referrer_source') };
    }
    const keys = row['meta.key'] as string[], values = row['meta.value'] as string[];
    if (new Set(keys).size !== keys.length) throw new HttpError(422, 'CE properties contain duplicate keys; an explicit mapping is required');
    return { session_id: session, visitor_id: visitor, received_at: at, name: row.name, hostname: text(row, 'hostname'), pathname: row.pathname, props: Object.fromEntries(keys.map((key, i) => [key, values[i]])), interactive: false, interactive_known: false,
      referrer: text(row, 'referrer'), source: text(row, 'referrer_source'), ...Object.fromEntries(['source', 'medium', 'campaign', 'content', 'term'].map(k => ['utm_' + k, text(row, 'utm_' + k)])), browser: text(row, 'browser'), browser_version: text(row, 'browser_version'), os: text(row, 'operating_system'), os_version: text(row, 'operating_system_version'), device: text(row, 'screen_size'), country: clean(row, 'country_code'), region: text(row, 'subdivision1_code'), region2: text(row, 'subdivision2_code'), city: '', city_geoname_id: row.city_geoname_id ?? null, acquisition_channel: row.acquisition_channel || null,
      scroll_depth: row.scroll_depth ?? null, engagement_time: row.engagement_time ?? '0', revenue_amount: row.revenue_source_amount ?? null, revenue_currency: clean(row, 'revenue_source_currency') || null, revenue_reporting_amount: row.revenue_reporting_amount ?? null, revenue_reporting_currency: clean(row, 'revenue_reporting_currency') || null };
  }
  async append(site: string, id: string, file: CeFile, offset: number, records: RecordRow[], header?: StagingHeader) {
    const m = await this.stagingManifest(site, id, header), expected = m.manifest.files.find(f => f.filename === file.filename && f.siteId === m.spec.sourceSiteId);
    if (!expected || canonical(expected) !== canonical(file) || !['staging', 'ready', 'published'].includes(m.state)) throw new HttpError(409, 'CE import is not writable');
    if (!Number.isSafeInteger(offset) || offset < 0 || !records.length || records.length > 128 || Buffer.byteLength(canonical(records)) > 3 * 1024 ** 2 || offset + records.length > file.rows) throw new HttpError(413, 'CE staging chunk exceeds limits');
    const digest = sha(canonical(records));
    return this.transaction(async () => {
      const old = (await this.rows(`SELECT * FROM ${this.db}.ce_chunks WHERE import_id=? AND filename=? AND row_offset=?`, [id, file.filename, BigInt(offset)]))[0];
      if (old) {
        if (old.sha256 !== digest || Number(old.row_count) !== records.length) throw new HttpError(409, 'CE source changed during retry');
        return;
      }
      await this.c.run(`INSERT INTO ${this.db}.ce_files(import_id,filename) VALUES (?,?) ON CONFLICT DO NOTHING`, [id, file.filename]);
      const staged = (await this.rows(`SELECT * FROM ${this.db}.ce_files WHERE import_id=? AND filename=?`, [id, file.filename]))[0]!;
      if (m.state !== 'staging' || staged.sealed || Number(staged.staged_rows) !== offset) throw new HttpError(409, 'CE chunk is out of order or already sealed');
      const values: DuckDBValue[] = [];
      for (const [i, record] of records.entries()) {
        const normalized = this.normalize(m.manifest, m.spec, file, record);
        values.push(id, file.filename, BigInt(offset + i), ceReceiptId(m.manifest.snapshotId, file, offset + i), file.table, text(record, 'import_id'), text(record, 'session_id'), text(record, 'user_id'), rawTables.includes(file.table) ? BigInt(timestamp(record.timestamp)) : null, canonical(normalized), canonical(record));
      }
      await this.c.run(`INSERT INTO ${this.db}.ce_records VALUES ${records.map(() => '(' + Array(11).fill('?').join(',') + ')').join(',')}`, values);
      await this.c.run(`INSERT INTO ${this.db}.ce_chunks VALUES (?,?,?,?,?)`, [id, file.filename, BigInt(offset), digest, records.length]);
      await this.c.run(`UPDATE ${this.db}.ce_files SET staged_rows=staged_rows+? WHERE import_id=? AND filename=?`, [records.length, id, file.filename]);
    });
  }
  async finish(site: string, id: string, file: CeFile, actual: { rows: number; bytes: number; sha256: string }) {
    const m = (await this.rows(`SELECT state FROM ${this.db}.ce_manifests WHERE id=? AND site_id=?`, [id, site]))[0];
    if (!m) throw new HttpError(404, 'CE import not found');
    if (!['staging', 'ready', 'published'].includes(m.state) || actual.rows !== file.rows || actual.bytes !== file.bytes || actual.sha256 !== file.sha256) throw new HttpError(422, 'CE partition checksum or size mismatch');
    const stored = (await this.rows(`SELECT staged_rows FROM ${this.db}.ce_files WHERE import_id=? AND filename=?`, [id, file.filename]))[0];
    if (Number(stored?.staged_rows) !== file.rows) throw new HttpError(422, 'CE partition row reconciliation failed');
    await this.c.run(`UPDATE ${this.db}.ce_files SET sealed=true WHERE import_id=? AND filename=?`, [id, file.filename]);
  }
  private sources(m: Awaited<ReturnType<CeStorage['manifest']>>): HistorySource[] {
    const imports = (m.config.tables.site_imports || []).filter(r => r.site_id === m.spec.sourceSiteId);
    if (imports.length > 1000 || new Set(imports.map(r => r.id)).size !== imports.length) throw new HttpError(422, 'CE history source inventory is invalid or too large');
    const legacy = imports.filter(r => r.legacy === true && r.status === 'completed');
    if (legacy.length > 1) throw new HttpError(422, 'Multiple CE legacy imports require an explicit source mapping');
    return imports.map(r => {
      const sourceId = uint64(r.id), status = String(r.status);
      if (!['pending', 'importing', 'failed', 'completed'].includes(status) || !sourceId || typeof r.source !== 'string') throw new HttpError(422, 'Unknown CE history source state');
      const start = r.start_date == null ? null : day(r.start_date), end = r.end_date == null ? null : day(r.end_date);
      if (status === 'completed' && (!start || !end || start > end || end === '9999-12-31')) throw new HttpError(422, 'Completed CE history source has no valid coverage');
      return { id: 'ceh_' + sha(canonical([m.id, sourceId])), sourceIds: legacy[0] === r ? [sourceId, '0'] : [sourceId], source: 'plausible-ce/' + r.source.slice(0, 100), status, start, end };
    });
  }
  async seal(site: string, id: string) {
    const m = await this.manifest(site, id);
    if (!['staging', 'ready', 'published'].includes(m.state)) throw new HttpError(409, 'CE import cannot be validated');
    if (m.state !== 'staging') return this.preview(site, id);
    const files = m.manifest.files.filter(f => f.siteId === m.spec.sourceSiteId), staged = await this.rows(`SELECT * FROM ${this.db}.ce_files WHERE import_id=?`, [id]);
    if (staged.length !== files.length || files.some(f => !staged.some(s => s.filename === f.filename && s.sealed && Number(s.staged_rows) === f.rows))) throw new HttpError(422, 'CE package staging is incomplete');
    const raw = `${this.db}.ce_records`, parameters = [id, id];
    const counts = (await this.rows(`WITH e AS (SELECT session_id,visitor_id,event_at,json_extract_string(normalized,'/name') AS event_name FROM ${raw} WHERE import_id=? AND source_table='events_v2'),
      s AS (SELECT session_id,visitor_id,event_at,decoded.started_at,decoded.events,decoded.pageviews FROM (SELECT session_id,visitor_id,event_at,from_json(normalized,'{"started_at":"BIGINT","events":"BIGINT","pageviews":"BIGINT"}') decoded FROM ${raw} WHERE import_id=? AND source_table='sessions_v2'))
      SELECT (SELECT count(*) FROM e)::VARCHAR events,(SELECT count(*) FROM s)::VARCHAR sessions,
      (SELECT count(*) FROM (SELECT session_id FROM s GROUP BY session_id HAVING count(*)>1))::VARCHAR ambiguous_session_ids,
      (SELECT count(*) FROM e WHERE NOT EXISTS(SELECT 1 FROM s WHERE s.session_id=e.session_id AND s.visitor_id=e.visitor_id))::VARCHAR orphan_events,
      (SELECT count(*) FROM e JOIN s USING(session_id) WHERE e.event_at<s.started_at OR (e.event_name!='engagement' AND e.event_at>s.event_at))::VARCHAR outside_session,
      (SELECT count(*) FROM s WHERE s.events!=(SELECT count(*) FROM e WHERE e.session_id=s.session_id AND e.event_name!='engagement') OR s.pageviews!=(SELECT count(*) FROM e WHERE e.session_id=s.session_id AND e.event_name='pageview'))::VARCHAR session_count_mismatches,
      (SELECT count(DISTINCT session_id) FROM (SELECT session_id,event_at FROM e WHERE event_name!='engagement' GROUP BY session_id,event_at HAVING count(*)>1))::VARCHAR uncertain_order_sessions`, parameters))[0]!;
    for (const key of ['ambiguous_session_ids', 'orphan_events', 'outside_session', 'session_count_mismatches']) if (counts[key] !== '0') throw new HttpError(422, `CE reconciliation failed: ${key}=${counts[key]}`);
    const sources = this.sources(m), known = sources.flatMap(s => s.sourceIds);
    const unknown = await this.rows(`SELECT DISTINCT source_id FROM ${raw} WHERE import_id=? AND source_table NOT IN ('events_v2','sessions_v2') AND source_id NOT IN (SELECT json_extract_string(value,'$') FROM json_each(?)) LIMIT 1`, [id, canonical(known)]);
    if (unknown.length) throw new HttpError(422, 'CE history rows have no source metadata; explicit mapping required');
    return this.transaction(async () => {
      for (const source of sources.filter(s => s.status === 'completed')) await this.stageHistory(m, source);
      const summary = { ...counts, historySources: sources.map(s => ({ source: s.source, sourceIds: s.sourceIds, state: s.status, start: s.start, end: s.end })), excludedHistorySources: sources.filter(s => s.status !== 'completed').length, configuration: 'awaiting-control-plane-mapping', rotationRequired: m.config.rotationRequired, orderQuality: 'timestamp-only' };
      await this.c.run(`UPDATE ${this.db}.ce_manifests SET state='ready',summary=?,error=NULL WHERE id=?`, [canonical(summary), id]);
      return { id, state: 'ready', summary };
    });
  }
  private async stageHistory(m: Awaited<ReturnType<CeStorage['manifest']>>, source: HistorySource) {
    await this.c.run(`INSERT INTO ${this.db}.import_manifests(id,site_id,timezone,source,state,sha256,created_at,ce_parent_id) VALUES (?,?,?,?,'ready',?,?,?)`, [source.id, m.site_id, m.spec.timezone, source.source, sha(canonical([m.sha256, source.sourceIds])), BigInt(Date.now()), m.id]);
    for (const [table, schema] of Object.entries(schemas)) {
      const columns = Object.keys(schema).filter(k => m.manifest.tables.find(t => t.name === table)!.columns.some(c => c.name === k));
      const filename = `${table}_${source.start!.replaceAll('-', '')}_${source.end!.replaceAll('-', '')}.csv`;
      const where = `FROM ${this.db}.ce_records r WHERE import_id=? AND source_table=? AND source_id IN (SELECT json_extract_string(value,'$') FROM json_each(?))`;
      const args = [m.id, table, canonical(source.sourceIds)];
      if ((await this.rows(`SELECT 1 ${where} AND (CAST(${jsonField('date')} AS DATE)<CAST(? AS DATE) OR CAST(${jsonField('date')} AS DATE)>CAST(? AS DATE)) LIMIT 1`, [...args, source.start, source.end])).length) throw new HttpError(422, 'CE history row is outside its source coverage');
      const types = Object.fromEntries(columns.map(k => [k, sqlType[schema[k as keyof typeof schema]]]));
      await this.c.run(`INSERT INTO ${this.db}.${table}(import_id,file_id,row_index,${columns.map(k => '"' + k + '"').join(',')}) SELECT ?,?,row_number() OVER(ORDER BY filename,row_index)-1,${columns.map(k => `decoded."${k}"`).join(',')} FROM (SELECT filename,row_index,from_json(normalized,?) decoded ${where}) decoded_rows`, [source.id, filename, canonical(types), ...args]);
      const totals = (await this.rows(`SELECT count(*)::VARCHAR n,${metricColumns(table as Dataset).map(k => `CASE WHEN count(*) FILTER(WHERE "${k}" IS NULL)>0 THEN NULL ELSE coalesce(sum("${k}"),0)::VARCHAR END "${k}"`).join(',')} FROM ${this.db}.${table} WHERE import_id=?`, [source.id]))[0]!;
      for (const key of metricColumns(table as Dataset)) if (!columns.includes(key)) totals[key] = null;
      const file = { filename, dataset: table, startDate: source.start, endDate: source.end, columns, rows: Number(totals.n), totals, bytes: 0, sha256: sha(canonical([m.sha256, source.id, table])) };
      await this.c.run(`INSERT INTO ${this.db}.import_files(import_id,filename,dataset,start_date,end_date,columns_json,row_count,sha256,summary) VALUES (?,?,?,?,?,?,?,?,?)`, [source.id, filename, table, source.start, source.end, canonical(columns), BigInt(totals.n), file.sha256, canonical(file)]);
    }
    await this.c.run(`UPDATE ${this.db}.import_manifests SET summary=? WHERE id=?`, [canonical({ ceParentId: m.id, sourceIds: source.sourceIds, supportsEventSequences: false }), source.id]);
  }
  async preview(site: string, id: string) {
    const m = await this.manifest(site, id);
    if (!['ready', 'published'].includes(m.state)) throw new HttpError(409, 'CE import has not finished validation');
    const children = await this.rows(`SELECT id FROM ${this.db}.import_manifests WHERE ce_parent_id=?`, [id]);
    const ranges = [{ import_id: id, dataset: 'ce-raw', start_at: m.spec.start, end_at: m.spec.end }, ...await this.rows(`SELECT f.import_id,f.dataset,epoch_ms(timezone(?,CAST(f.start_date AS TIMESTAMP))) start_at,epoch_ms(timezone(?,CAST(f.end_date AS TIMESTAMP)+INTERVAL '1 day')) end_at FROM ${this.db}.import_files f JOIN ${this.db}.import_manifests m ON m.id=f.import_id WHERE m.ce_parent_id=?`, [m.spec.timezone, m.spec.timezone, id])];
    const owned = [id, ...children.map(c => c.id)], conflicts: { reason: string; importId?: string; dataset?: string }[] = [];
    for (const [i, r] of ranges.entries()) {
      if (Number(r.end_at) > Date.now()) conflicts.push({ reason: 'unfinished_coverage', dataset: r.dataset });
      if (ranges.slice(0, i).some(p => (p.dataset === r.dataset || p.dataset === 'ce-raw' || r.dataset === 'ce-raw') && Number(p.start_at) < Number(r.end_at) && Number(p.end_at) > Number(r.start_at))) conflicts.push({ reason: 'overlapping_source_coverage', dataset: r.dataset });
      const overlap = await this.rows(`SELECT import_id FROM ${this.db}.source_coverage WHERE site_id=? AND (dataset=? OR dataset='ce-raw' OR ?='ce-raw') AND start_at<? AND end_at>? AND import_id NOT IN (SELECT json_extract_string(value,'$') FROM json_each(?)) LIMIT 1`, [site, r.dataset, r.dataset, BigInt(r.end_at), BigInt(r.start_at), canonical(owned)]);
      if (overlap.length) conflicts.push({ reason: 'published_coverage', importId: overlap[0]!.import_id, dataset: r.dataset });
      if ((await this.rows(`SELECT 1 FROM ${this.readDb}.events WHERE site_id=? AND received_at>=? AND received_at<? AND import_id IS DISTINCT FROM ? LIMIT 1`, [site, BigInt(r.start_at), BigInt(r.end_at), id])).length) conflicts.push({ reason: 'existing_event_coverage', dataset: r.dataset });
    }
    return { id, state: m.state, summary: m.summary, ranges, conflicts, canPublish: !conflicts.length };
  }
  async publish(site: string, id: string) {
    const result = await this.transaction(async () => {
      const m = await this.manifest(site, id);
      if (m.state === 'published') return { id, state: 'published', duplicate: true };
      const preview = await this.preview(site, id);
      if (!preview.canPublish) throw new HttpError(409, `CE coverage conflict: ${preview.conflicts[0]!.reason}`);
      const sessionTypes: Record<string, string> = { id: 'VARCHAR', visitor_id: 'VARCHAR', latest_visitor_id: 'VARCHAR', started_at: 'BIGINT', last_at: 'BIGINT', last_behavior_at: 'BIGINT', pageviews: 'BIGINT', events: 'BIGINT', is_bounce: 'BOOLEAN', entry_page: 'VARCHAR', exit_page: 'VARCHAR', source: 'VARCHAR' };
      await this.c.run(`INSERT INTO ${this.db}.sessions(${Object.keys(sessionTypes).join(',')},site_id,import_id) SELECT ${Object.keys(sessionTypes).map(k => `decoded.${k}`).join(',')},?,? FROM (SELECT from_json(normalized,?) decoded FROM ${this.db}.ce_records WHERE import_id=? AND source_table='sessions_v2') r`, [site, id, canonical(sessionTypes), id]);
      const eventTypes: Record<string, string> = { session_id: 'VARCHAR', visitor_id: 'VARCHAR', received_at: 'BIGINT', name: 'VARCHAR', hostname: 'VARCHAR', pathname: 'VARCHAR', props: 'JSON', interactive: 'BOOLEAN', interactive_known: 'BOOLEAN', referrer: 'VARCHAR', source: 'VARCHAR', utm_source: 'VARCHAR', utm_medium: 'VARCHAR', utm_campaign: 'VARCHAR', utm_content: 'VARCHAR', utm_term: 'VARCHAR', browser: 'VARCHAR', browser_version: 'VARCHAR', os: 'VARCHAR', os_version: 'VARCHAR', device: 'VARCHAR', country: 'VARCHAR', region: 'VARCHAR', region2: 'VARCHAR', city: 'VARCHAR', city_geoname_id: 'UINTEGER', acquisition_channel: 'VARCHAR', scroll_depth: 'INTEGER', engagement_time: 'BIGINT', revenue_amount: 'DECIMAL(18,3)', revenue_currency: 'VARCHAR', revenue_reporting_amount: 'DECIMAL(18,3)', revenue_reporting_currency: 'VARCHAR' };
      // Events carry no unique index, so a repeated source receipt is refused here.
      if ((await this.rows(`SELECT 1 FROM ${this.db}.ce_records WHERE import_id=? AND source_table='events_v2' GROUP BY receipt_id HAVING count(*)>1 LIMIT 1`, [id])).length) throw new HttpError(409, 'CE events contain a repeated receipt identity');
      // Decode the record once. Extracting every column separately parses the same
      // JSON dozens of times and can exceed the memory budget on small servers.
      await this.c.run(`INSERT INTO ${this.db}.events(${Object.keys(eventTypes).join(',')},id,site_id,import_id,sequence,order_quality,source_id) SELECT ${Object.keys(eventTypes).map(k => `decoded.${k}`).join(',')},'ce_'||sha256(?||receipt_id),?,?,0,'timestamp-only','plausible-ce' FROM (SELECT receipt_id,from_json(normalized,?) decoded FROM ${this.db}.ce_records WHERE import_id=? AND source_table='events_v2') r`, [site, site, id, canonical(eventTypes), id]);
      // Engagement can outlive the persisted CE session's last behavioral event.
      await this.c.run(`UPDATE ${this.db}.sessions s SET last_at=greatest(s.last_at,e.last_at) FROM (SELECT session_id,max(received_at) last_at FROM ${this.db}.events WHERE import_id=? GROUP BY session_id) e WHERE s.id=e.session_id AND s.import_id=?`, [id, id]);
      for (const r of preview.ranges) await this.c.run(`INSERT INTO ${this.db}.source_coverage VALUES (?,?,?,?,?,?)`, [r.import_id, site, r.dataset, BigInt(r.start_at), BigInt(r.end_at), m.spec.timezone]);
      await this.c.run(`UPDATE ${this.db}.import_manifests SET state='published',published_at=? WHERE ce_parent_id=?`, [BigInt(Date.now()), id]);
      await this.c.run(`UPDATE ${this.db}.ce_manifests SET state='published',published_at=? WHERE id=?`, [BigInt(Date.now()), id]);
      // Staged raw payloads are never read after publish; revoke deletes by import_id and retries verify ce_chunks/ce_files.
      await this.c.run(`DELETE FROM ${this.db}.ce_records WHERE import_id=?`, [id]);
      return { id, state: 'published', duplicate: false };
    });
    this.beforeCheckpoint?.();
    if (!result.duplicate) await checkpointCatalog(this.c, this.db);
    return result;
  }
  async revoke(site: string, id: string) {
    await this.manifest(site, id);
    const result = await this.transaction(async () => {
      for (const table of Object.keys(schemas)) await this.c.run(`DELETE FROM ${this.db}.${table} WHERE import_id IN (SELECT id FROM ${this.db}.import_manifests WHERE ce_parent_id=?)`, [id]);
      for (const table of ['source_coverage', 'import_files', 'import_chunks']) await this.c.run(`DELETE FROM ${this.db}.${table} WHERE import_id=? OR import_id IN (SELECT id FROM ${this.db}.import_manifests WHERE ce_parent_id=?)`, [id, id]);
      for (const table of ['events', 'sessions', 'ce_records', 'ce_files', 'ce_chunks']) await this.c.run(`DELETE FROM ${this.db}.${table} WHERE import_id=?`, [id]);
      await this.c.run(`UPDATE ${this.db}.import_manifests SET state='revoked' WHERE ce_parent_id=?`, [id]);
      await this.c.run(`UPDATE ${this.db}.ce_manifests SET state='revoked' WHERE id=?`, [id]);
      return { id, state: 'revoked' };
    });
    this.beforeCheckpoint?.();
    await checkpointCatalog(this.c, this.db);
    return result;
  }
  async fail(site: string, id: string) {
    await this.manifest(site, id);
    await this.c.run(`UPDATE ${this.db}.ce_manifests SET state='failed',error='CE staging failed; inspect the sanitized migration error' WHERE id=? AND state='staging'`, [id]);
  }
}
