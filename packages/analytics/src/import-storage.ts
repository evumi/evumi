import { createHash } from 'node:crypto';
import type { DuckDBConnection, DuckDBValue } from '@duckdb/node-api';
import { HttpError, validTimezone } from '@evumi/shared';
import { schemas, dataset, day, metricColumns, normalizeRow, parseFilename, validColumns, type ImportSpec, type ImportFile, type ImportChunk, type ParsedFile, type Dataset } from '@evumi/imports';
import { checkpointCatalog } from './checkpoint';

type Row = Record<string, any>;
export type ImportPublishOptions = { nativePolicy?: 'preserve-sequences' };
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sqlType = { date: 'DATE', string: 'VARCHAR', u32: 'UINTEGER', u64: 'UBIGINT' };
const metricsSql = (table: Dataset, alias = '') => metricColumns(table).map(k => `CASE WHEN count(*) FILTER(WHERE ${alias}"${k}" IS NULL)>0 THEN NULL ELSE coalesce(sum(${alias}"${k}"),0)::VARCHAR END AS "${k}"`).join(',');

export async function createImportTables(connection: DuckDBConnection, db: string) {
  await connection.run(`
    CREATE TABLE IF NOT EXISTS ${db}.import_manifests (
      id VARCHAR PRIMARY KEY,site_id VARCHAR NOT NULL,timezone VARCHAR NOT NULL,source VARCHAR NOT NULL,
      state VARCHAR NOT NULL,sha256 VARCHAR,summary VARCHAR,error VARCHAR,created_at BIGINT NOT NULL,published_at BIGINT
    );
    CREATE TABLE IF NOT EXISTS ${db}.import_files (
      import_id VARCHAR,filename VARCHAR,dataset VARCHAR,start_date DATE,end_date DATE,columns_json VARCHAR,
      row_count BIGINT NOT NULL DEFAULT 0,sha256 VARCHAR,summary VARCHAR,PRIMARY KEY(import_id,filename)
    );
    CREATE TABLE IF NOT EXISTS ${db}.import_chunks (
      import_id VARCHAR,filename VARCHAR,row_offset BIGINT,sha256 VARCHAR,row_count INTEGER,PRIMARY KEY(import_id,filename,row_offset)
    );
    CREATE TABLE IF NOT EXISTS ${db}.source_coverage (
      import_id VARCHAR,site_id VARCHAR,dataset VARCHAR,start_at BIGINT,end_at BIGINT,timezone VARCHAR,
      PRIMARY KEY(import_id,dataset,start_at,end_at)
    );
    CREATE INDEX IF NOT EXISTS source_coverage_lookup ON ${db}.source_coverage(site_id,dataset,start_at,end_at);
    CREATE TABLE IF NOT EXISTS ${db}.import_native_precedence (
      import_id VARCHAR,site_id VARCHAR,start_at BIGINT,end_at BIGINT,
      PRIMARY KEY(import_id,start_at,end_at)
    );
    INSERT INTO ${db}.schema_migrations VALUES (4) ON CONFLICT DO NOTHING;
  `);
  for (const [table, columns] of Object.entries(schemas)) await connection.run(`
    CREATE TABLE IF NOT EXISTS ${db}.${table} (
      import_id VARCHAR NOT NULL,file_id VARCHAR NOT NULL,row_index BIGINT NOT NULL,
      ${Object.entries(columns).map(([key, kind]) => `"${key}" ${sqlType[kind]}`).join(',')},
      PRIMARY KEY(import_id,file_id,row_index)
    );
    CREATE INDEX IF NOT EXISTS ${table}_time ON ${db}.${table}(import_id,date);
  `);
  await connection.run(`ALTER TABLE ${db}.imported_sources ADD COLUMN IF NOT EXISTS channel VARCHAR; ALTER TABLE ${db}.imported_locations ADD COLUMN IF NOT EXISTS city_name VARCHAR;`);
}

/** All calls must run under AnalyticsStore's serial gate and its single connection. */
export class ImportStorage {
  constructor(private connection: DuckDBConnection, private db: string, private beforeCheckpoint?: () => void, private readDb = db) {}
  private async rows(sql: string, values: DuckDBValue[] = []): Promise<Row[]> {
    return (await this.connection.runAndReadAll(sql, values)).getRowObjectsJson() as Row[];
  }
  private async transaction<T>(operation: () => Promise<T>): Promise<T> {
    await this.connection.run('BEGIN');
    try { const value = await operation(); await this.connection.run('COMMIT'); return value; }
    catch (error) { await this.connection.run('ROLLBACK').catch(() => {}); throw error; }
  }
  async manifest(siteId: string, id: string) {
    const row = (await this.rows(`SELECT * FROM ${this.db}.import_manifests WHERE id=? AND site_id=?`, [id,siteId]))[0];
    if (!row) throw new HttpError(404, 'Import not found');
    return row;
  }
  async begin(spec: ImportSpec) {
    const existing = (await this.rows(`SELECT * FROM ${this.db}.import_manifests WHERE id=?`, [spec.id]))[0];
    if (existing) {
      if (existing.ce_parent_id) throw new HttpError(409, 'Manage this history source through its CE migration');
      if (existing.site_id !== spec.siteId || existing.timezone !== spec.timezone || existing.source !== spec.source) throw new HttpError(409, 'Import identity cannot change');
      if (existing.state === 'revoked') throw new HttpError(409, 'Revoked import requires a new run');
      if (existing.state === 'failed') await this.connection.run(`UPDATE ${this.db}.import_manifests SET state='staging',error=NULL WHERE id=?`, [spec.id]);
    } else await this.connection.run(`INSERT INTO ${this.db}.import_manifests(id,site_id,timezone,source,state,created_at) VALUES (?,?,?,?,'staging',?)`, [spec.id,spec.siteId,spec.timezone,spec.source,BigInt(Date.now())]);
    return this.manifest(spec.siteId, spec.id);
  }
  private async file(id: string, input: ImportFile) {
    const meta = parseFilename(input.filename);
    if (meta.dataset !== input.dataset || meta.startDate !== input.startDate || meta.endDate !== input.endDate) throw new HttpError(422, 'Inconsistent import file metadata');
    const columns = validColumns(meta.dataset, input.columns);
    const existing = (await this.rows(`SELECT * FROM ${this.db}.import_files WHERE import_id=? AND filename=?`, [id,meta.filename]))[0];
    if (existing) {
      if (existing.columns_json !== JSON.stringify(columns)) throw new HttpError(409, 'Import file columns changed during retry');
      return existing;
    }
    const count = Number((await this.rows(`SELECT count(*) n FROM ${this.db}.import_files WHERE import_id=?`, [id]))[0]!.n);
    if (count >= 100) throw new HttpError(413, 'Import file limit reached');
    await this.connection.run(`INSERT INTO ${this.db}.import_files(import_id,filename,dataset,start_date,end_date,columns_json) VALUES (?,?,?,?,?,?)`, [id,meta.filename,meta.dataset,meta.startDate,meta.endDate,JSON.stringify(columns)]);
    return { row_count: '0', sha256: null };
  }
  async append(siteId: string, id: string, chunk: ImportChunk) {
    const manifest = await this.manifest(siteId,id);
    if (!['staging','ready','published'].includes(manifest.state)) throw new HttpError(409, 'Import is not writable');
    if (!Number.isSafeInteger(chunk.offset) || chunk.offset < 0 || !chunk.rows.length || chunk.rows.length > 512 || Buffer.byteLength(JSON.stringify(chunk)) > 1024*1024) throw new HttpError(413, 'Import chunk exceeds limits');
    return this.transaction(async () => {
      const file = await this.file(id,chunk.file);
      const normalized = chunk.rows.map(row => normalizeRow(chunk.file,row)), sha = fingerprint(normalized);
      const previous = (await this.rows(`SELECT sha256,row_count FROM ${this.db}.import_chunks WHERE import_id=? AND filename=? AND row_offset=?`, [id,chunk.file.filename,BigInt(chunk.offset)]))[0];
      if (previous) {
        if (previous.sha256 !== sha || Number(previous.row_count) !== normalized.length) throw new HttpError(409, 'Import source changed during retry');
        return { duplicate: true, rows: 0 };
      }
      if (manifest.state !== 'staging' || file.sha256 || Number(file.row_count) !== chunk.offset) throw new HttpError(409, 'Import chunk is out of order');
      const total = Number((await this.rows(`SELECT coalesce(sum(row_count),0) n FROM ${this.db}.import_files WHERE import_id=?`, [id]))[0]!.n);
      if (total + normalized.length > 10_000_000) throw new HttpError(413, 'Import row limit reached');
      const columns = Object.keys(schemas[chunk.file.dataset]);
      const values: DuckDBValue[] = normalized.flatMap((row,i) => [id,chunk.file.filename,BigInt(chunk.offset+i),...columns.map(key => {
        const value = row[key];
        return value == null ? null : ['u32','u64'].includes((schemas[chunk.file.dataset] as Record<string,string>)[key]!) ? BigInt(value) : value;
      })]);
      await this.connection.run(`INSERT INTO ${this.db}.${chunk.file.dataset} (import_id,file_id,row_index,${columns.map(k=>`"${k}"`).join(',')}) VALUES ${normalized.map(()=>`(${Array(columns.length+3).fill('?').join(',')})`).join(',')}`, values);
      await this.connection.run(`INSERT INTO ${this.db}.import_chunks VALUES (?,?,?,?,?)`, [id,chunk.file.filename,BigInt(chunk.offset),sha,normalized.length]);
      await this.connection.run(`UPDATE ${this.db}.import_files SET row_count=row_count+? WHERE import_id=? AND filename=?`, [normalized.length,id,chunk.file.filename]);
      return { duplicate: false, rows: normalized.length };
    });
  }
  async finish(siteId: string, id: string, file: ParsedFile) {
    const manifest = await this.manifest(siteId,id);
    if (!['staging','ready','published'].includes(manifest.state)) throw new HttpError(409, 'Import is not writable');
    if (!/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.bytes) || file.bytes < 0) throw new HttpError(422, 'Invalid source checksum');
    return this.transaction(async () => {
      const existing = await this.file(id,file);
      if (Number(existing.row_count) !== file.rows || (existing.sha256 && existing.sha256 !== file.sha256)) throw new HttpError(409, 'Import source count or checksum changed');
      const actual = (await this.rows(`SELECT count(*) n,${metricsSql(file.dataset)} FROM ${this.db}.${file.dataset} WHERE import_id=? AND file_id=?`, [id,file.filename]))[0]!;
      if (Number(actual.n) !== file.rows) throw new HttpError(422, 'Import row reconciliation failed');
      for (const key of metricColumns(file.dataset)) {
        const expected = file.totals[key], stored = !file.rows && !file.columns.includes(key) ? null : actual[key];
        if (expected !== stored) throw new HttpError(422, `Import reconciliation failed for ${key}`);
      }
      await this.connection.run(`UPDATE ${this.db}.import_files SET sha256=?,summary=? WHERE import_id=? AND filename=?`, [file.sha256,JSON.stringify(file),id,file.filename]);
    });
  }
  /**
   * Discards the rows a converted source (Umami) staged before it failed or was interrupted.
   * Its daily rows depend on the whole upload, so a retry stages again from the start instead
   * of resuming chunk by chunk. Only an import still being staged can be reset.
   */
  async resetStaging(siteId: string, id: string) {
    const manifest = await this.manifest(siteId,id);
    if (manifest.state !== 'staging') throw new HttpError(409, 'Import is not writable');
    await this.transaction(async () => {
      for (const table of Object.keys(schemas)) await this.connection.run(`DELETE FROM ${this.db}.${table} WHERE import_id=?`, [id]);
      for (const table of ['import_chunks','import_files']) await this.connection.run(`DELETE FROM ${this.db}.${table} WHERE import_id=?`, [id]);
    });
  }
  /** The earliest stored event of the site in [from, to): where already collected data begins. */
  async firstEventAt(siteId: string, from: number, to: number) {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to) throw new HttpError(422, 'Invalid import range');
    const first = (await this.rows(`SELECT min(received_at) first_at FROM ${this.readDb}.events WHERE site_id=? AND received_at>=? AND received_at<?`, [siteId,BigInt(from),BigInt(to)]))[0]?.first_at;
    return first == null ? null : Number(first);
  }
  /** `details` describes how a converted source was read; it is shown with the preview. */
  async seal(siteId: string, id: string, expectedFiles: string[], details?: Record<string, unknown>) {
    const manifest = await this.manifest(siteId,id);
    if (!['staging','ready','published'].includes(manifest.state)) throw new HttpError(409, 'Import is not ready to validate');
    const files = await this.rows(`SELECT * FROM ${this.db}.import_files WHERE import_id=? ORDER BY filename`, [id]);
    if (!files.length || files.some(f=>!f.sha256 || !f.summary) || fingerprint(files.map(f=>f.filename).sort()) !== fingerprint([...expectedFiles].sort())) throw new HttpError(422, 'Incomplete import files');
    const bytes = files.reduce((n,f)=>n+JSON.parse(f.summary).bytes,0);
    if (bytes > 2*1024*1024*1024) throw new HttpError(413, 'Import exceeds byte limit');
    const sha256 = fingerprint(files.map(f=>[f.filename,f.sha256]));
    if (manifest.sha256 && manifest.sha256 !== sha256) throw new HttpError(409, 'Import package changed');
    const previous = manifest.summary ? JSON.parse(manifest.summary).details : undefined;
    const summary = { files: files.map(f=>JSON.parse(f.summary)), bytes, rows: files.reduce((n,f)=>n+Number(f.row_count),0), supportsEventSequences: false, ...(details ?? previous ? { details: details ?? previous } : {}) };
    if (manifest.state !== 'published') await this.connection.run(`UPDATE ${this.db}.import_manifests SET state='ready',sha256=?,summary=?,error=NULL WHERE id=?`, [sha256,JSON.stringify(summary),id]);
    return { ...(await this.manifest(siteId,id)), id, state: manifest.state === 'published' ? 'published' : 'ready', summary };
  }
  private async ranges(manifest: Row) {
    return this.rows(`SELECT filename,dataset,start_date,end_date,
      epoch_ms(timezone(?,CAST(start_date AS TIMESTAMP))) start_at,
      epoch_ms(timezone(?,CAST(end_date AS TIMESTAMP)+INTERVAL '1 day')) end_at
      FROM ${this.db}.import_files WHERE import_id=? ORDER BY dataset,start_date`, [manifest.timezone,manifest.timezone,manifest.id]);
  }
  async checkCoverage(siteId:string,input:{timezone:string;startDate:string;endDate:string;datasets:Dataset[]}) {
    const timezone=validTimezone(input.timezone),start=day(input.startDate),end=day(input.endDate);
    if(start>end||!Array.isArray(input.datasets)||input.datasets.length>10)throw new HttpError(422,'Invalid import range');
    const bounds=(await this.rows(`SELECT epoch_ms(timezone(?,CAST(? AS TIMESTAMP))) a,epoch_ms(timezone(?,CAST(? AS TIMESTAMP)+INTERVAL '1 day')) b`,[timezone,start,timezone,end]))[0]!;
    const conflicts:Array<{reason:string;dataset?:string;importId?:string}>=[];
    if(Number(bounds.b)>Date.now())conflicts.push({reason:'unfinished_calendar_day'});
    if((await this.rows(`SELECT id FROM ${this.readDb}.events WHERE site_id=? AND received_at>=? AND received_at<? LIMIT 1`,[siteId,BigInt(bounds.a),BigInt(bounds.b)])).length)conflicts.push({reason:'native_event_coverage'});
    for(const table of new Set(input.datasets.map(dataset))){const overlap=await this.rows(`SELECT import_id FROM ${this.db}.source_coverage WHERE site_id=? AND (dataset=? OR dataset='ce-raw') AND start_at<? AND end_at>? LIMIT 20`,[siteId,table,BigInt(bounds.b),BigInt(bounds.a)]);conflicts.push(...overlap.map(r=>({reason:'published_coverage',dataset:table,importId:r.import_id})));}
    return {start:Number(bounds.a),end:Number(bounds.b),conflicts,canImport:conflicts.length===0};
  }
  async preview(siteId: string, id: string, options: ImportPublishOptions = {}) {
    const manifest = await this.manifest(siteId,id);
    if (manifest.ce_parent_id) throw new HttpError(409, 'Manage this history source through its CE migration');
    if (!['ready','published'].includes(manifest.state)) throw new HttpError(409, 'Import has not finished validation');
    const ranges = await this.ranges(manifest), conflicts: Array<{ filename?: string; reason: string; importId?: string }> = [];
    if (options.nativePolicy !== undefined && options.nativePolicy !== 'preserve-sequences') throw new HttpError(422, 'Invalid native event policy');
    const stored = await this.rows(`SELECT 1 FROM ${this.db}.import_native_precedence WHERE import_id=? LIMIT 1`, [id]);
    const preserveSequences = options.nativePolicy === 'preserve-sequences' || stored.length > 0;
    if (preserveSequences) {
      if (!/^ga4:properties\/\d+$/.test(manifest.source)) throw new HttpError(422, 'Native precedence requires a GA4 source');
      const totals = ranges.filter(r=>r.dataset==='imported_visitors');
      // GA4 exports may use one file per day. Every dimension must have an exact
      // overview range so replacing a date cannot hide unrelated native counts.
      if (!totals.length || ranges.some(r=>!totals.some(t=>t.start_at===r.start_at && t.end_at===r.end_at))) throw new HttpError(422, 'GA4 precedence requires matching overview coverage');
    }
    const duplicate = (await this.rows(`SELECT id FROM ${this.db}.import_manifests WHERE site_id=? AND timezone=? AND sha256=? AND state='published' AND id!=? LIMIT 1`, [siteId,manifest.timezone,manifest.sha256,id]))[0];
    if (duplicate) conflicts.push({ reason: 'duplicate_package', importId: duplicate.id });
    for (const [index,range] of ranges.entries()) {
      if (Number(range.end_at) > Date.now()) conflicts.push({ filename: range.filename, reason: 'unfinished_calendar_day' });
      if (ranges.slice(0,index).some(r=>r.dataset===range.dataset && Number(r.start_at)<Number(range.end_at) && Number(r.end_at)>Number(range.start_at))) conflicts.push({ filename: range.filename, reason: 'overlapping_package_files' });
      const overlaps = await this.rows(`SELECT import_id FROM ${this.db}.source_coverage WHERE site_id=? AND (dataset=? OR dataset='ce-raw') AND start_at<? AND end_at>? AND import_id!=? LIMIT 20`, [siteId,range.dataset,BigInt(range.end_at),BigInt(range.start_at),id]);
      for (const overlap of overlaps) conflicts.push({ filename: range.filename, reason: 'published_coverage', importId: overlap.import_id });
      const native = await this.rows(`SELECT id FROM ${this.readDb}.events WHERE site_id=? AND received_at>=? AND received_at<? ${preserveSequences ? "AND source_id IS DISTINCT FROM 'native'" : ''} LIMIT 1`, [siteId,BigInt(range.start_at),BigInt(range.end_at)]);
      if (native.length) conflicts.push({ filename: range.filename, reason: 'native_event_coverage' });
    }
    return { id, state: manifest.state, timezone: manifest.timezone, source: manifest.source, sha256: manifest.sha256, summary: JSON.parse(manifest.summary), nativePolicy: preserveSequences ? 'preserve-sequences' : 'reject-overlap', ranges, conflicts, canPublish: !conflicts.length };
  }
  async publish(siteId: string, id: string, options: ImportPublishOptions = {}) {
    return this.transaction(async () => {
      const manifest = await this.manifest(siteId,id);
      if (manifest.ce_parent_id) throw new HttpError(409, 'Manage this history source through its CE migration');
      if (manifest.state === 'published') return { id, state: 'published', duplicate: true };
      const preview = await this.preview(siteId,id,options);
      if (preview.conflicts.length) throw new HttpError(409, `Import coverage conflict: ${preview.conflicts[0]!.reason}`);
      for (const range of preview.ranges) await this.connection.run(`INSERT INTO ${this.db}.source_coverage VALUES (?,?,?,?,?,?)`, [id,siteId,range.dataset,BigInt(range.start_at),BigInt(range.end_at),manifest.timezone]);
      if (preview.nativePolicy === 'preserve-sequences') for (const range of preview.ranges.filter(r=>r.dataset==='imported_visitors')) await this.connection.run(`INSERT INTO ${this.db}.import_native_precedence VALUES (?,?,?,?)`, [id,siteId,BigInt(range.start_at),BigInt(range.end_at)]);
      await this.connection.run(`UPDATE ${this.db}.import_manifests SET state='published',published_at=? WHERE id=?`, [BigInt(Date.now()),id]);
      return { id, state: 'published', duplicate: false };
    });
  }
  async revoke(siteId: string, id: string) {
    if ((await this.manifest(siteId,id)).ce_parent_id) throw new HttpError(409, 'Manage this history source through its CE migration');
    const result = await this.transaction(async () => {
      for (const table of Object.keys(schemas)) await this.connection.run(`DELETE FROM ${this.db}.${table} WHERE import_id=?`, [id]);
      for (const table of ['import_native_precedence','source_coverage','import_chunks','import_files']) await this.connection.run(`DELETE FROM ${this.db}.${table} WHERE import_id=?`, [id]);
      await this.connection.run(`UPDATE ${this.db}.import_manifests SET state='revoked' WHERE id=?`, [id]);
      return { id, state: 'revoked' };
    });
    this.beforeCheckpoint?.();
    await checkpointCatalog(this.connection, this.db);
    return result;
  }
  async fail(siteId: string, id: string, message: string) {
    await this.manifest(siteId,id);
    await this.connection.run(`UPDATE ${this.db}.import_manifests SET state='failed',error=? WHERE id=? AND state='staging'`, [message.slice(0,300),id]);
  }
  async list(siteId: string) {
    return this.rows(`SELECT id,source,state,timezone,sha256,summary,error,created_at,published_at FROM ${this.db}.import_manifests WHERE site_id=? ORDER BY created_at DESC LIMIT 100`, [siteId]);
  }
  async report(siteId: string, input: { dataset: Dataset; startDate: string; endDate: string; timezone: string; groupBy?: string[]; limit?: number; offset?: number }) {
    const table = dataset(input.dataset), start = day(input.startDate), end = day(input.endDate), timezone = validTimezone(input.timezone), groups = input.groupBy || [];
    const limit = input.limit ?? 50, offset = input.offset ?? 0;
    if (start > end || !Array.isArray(groups) || groups.length > 2 || new Set(groups).size !== groups.length || groups.some(g=>typeof g!=='string' || !Object.hasOwn(schemas[table],g) || metricColumns(table).includes(g)) || !Number.isInteger(limit) || limit<1 || limit>100 || !Number.isSafeInteger(offset) || offset<0 || offset>100000) throw new HttpError(422, 'Invalid imported report');
    const scope = `FROM ${this.db}.${table} r JOIN ${this.db}.import_manifests m ON m.id=r.import_id WHERE m.site_id=? AND m.state='published' AND m.timezone=? AND r.date>=? AND r.date<=?`;
    const values = [siteId,timezone,start,end], names = groups.map(g=>`r."${g}"`), select = names.length ? names.map(g=>`${g}::VARCHAR AS "${g.slice(3,-1)}"`).join(',')+',' : '';
    const rows = await this.rows(`SELECT ${select}count(*)::VARCHAR matched_rows,${metricsSql(table,'r.')} ${scope} ${names.length ? `GROUP BY ${names.join(',')}` : ''} ${names.length ? `ORDER BY ${names.join(',')}` : ''} LIMIT ? OFFSET ?`, [...values,limit+1,offset]);
    const totals = (await this.rows(`SELECT count(*)::VARCHAR matched_rows,${metricsSql(table,'r.')} ${scope}`, values))[0]!;
    const coverage = await this.rows(`SELECT DISTINCT c.import_id,c.start_at,c.end_at,c.timezone,m.source,f.columns_json FROM ${this.db}.source_coverage c JOIN ${this.db}.import_manifests m ON m.id=c.import_id JOIN ${this.db}.import_files f ON f.import_id=c.import_id AND f.dataset=c.dataset AND c.start_at=epoch_ms(timezone(c.timezone,CAST(f.start_date AS TIMESTAMP))) AND c.end_at=epoch_ms(timezone(c.timezone,CAST(f.end_date AS TIMESTAMP)+INTERVAL '1 day')) WHERE c.site_id=? AND c.dataset=? AND f.start_date<=? AND f.end_date>=? ORDER BY c.start_at`, [siteId,table,end,start]);
    const eligible=coverage.filter(c=>c.timezone===timezone);
    for(const metric of metricColumns(table)) if(!eligible.length || eligible.some(c=>!JSON.parse(c.columns_json).includes(metric))) totals[metric]=null;
    return { scope: 'imported-only', dataset: table, rows: rows.slice(0,limit), totals, hasMore: rows.length>limit, coverage, excluded: coverage.filter(c=>c.timezone!==timezone).map(c=>({ importId:c.import_id,reason:'timezone_mismatch' })), supportsEventSequences:false };
  }
}
