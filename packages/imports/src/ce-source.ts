import { ceConfigRules } from './ce-config';
export { ceConfigRules } from './ce-config';
import { SQL } from 'bun';
import { CeMigrationError, ceLimits, ceTables, fail, canonical, sha, uint64, validateTable, type CeColumn, type CeConfig, type CePartition, type CeTable } from './ce-schema';

export type CeSource = {
  inspect(): Promise<{ tables: CeTable[]; fingerprint: string }>;
  config(siteIds: string[]): Promise<CeConfig>;
  partitions(tables: CeTable[], siteIds: string[]): Promise<CePartition[]>;
  rows(table: CeTable, partition: CePartition): AsyncIterable<Uint8Array>;
  close(): Promise<void>;
};
const identifier = (name: string) => { if (!/^[a-zA-Z_][a-zA-Z0-9_.]*$/.test(name)) fail('Invalid CE SQL identifier'); return '`' + name + '`'; };
const timeColumn = (t: CeTable) => t.name === 'events_v2' ? 'timestamp' : t.name === 'sessions_v2' ? 'start' : 'date';
const final = (t: CeTable) => t.name === 'sessions_v2' ? ' FINAL' : '';
// String conversion happens in SQL so UInt64 and Decimal never pass through a JS number.
export function ceProjection(columns: CeColumn[]) {
  return columns.map(c => `${c.type === 'Array(String)' ? identifier(c.name) : c.type.startsWith('DateTime') ? `formatDateTime(${identifier(c.name)}, '%Y-%m-%d %H:%i:%S', 'UTC')` : `toString(${identifier(c.name)})`} AS ${identifier(c.name)}`).join(', ');
}
export class ClickHouseReader {
  private url: URL;
  constructor(private options: { url: string; database: string; user: string; password: string; fetch?: typeof fetch }) {
    this.url = new URL(options.url);
    if (!['http:', 'https:'].includes(this.url.protocol) || this.url.username || this.url.password || this.url.search || this.url.hash || !['', '/'].includes(this.url.pathname) || !/^[a-zA-Z_][a-zA-Z0-9_]{0,100}$/.test(options.database)) fail('Use a plain ClickHouse HTTP origin and a valid database name');
  }
  private async request(query: string, params: Record<string, string> = {}) {
    // These limits affect only the migration connection. No DDL/OPTIMIZE/INSERT is issued.
    const url = new URL(this.url);
    const settings = { database: this.options.database, readonly: '1', max_threads: '1', max_memory_usage: '268435456', max_bytes_before_external_sort: '67108864', max_execution_time: '120', prefer_column_name_to_alias: '1', optimize_move_to_prewhere: '0', optimize_move_to_prewhere_if_final: '0', output_format_json_quote_64bit_integers: '1' };
    for (const [k, v] of Object.entries(settings)) url.searchParams.set(k, v);
    for (const [k, v] of Object.entries(params)) url.searchParams.set('param_' + k, v);
    let response: Response;
    try { response = await (this.options.fetch ?? fetch)(url, { method: 'POST', headers: { 'X-ClickHouse-User': this.options.user, 'X-ClickHouse-Key': this.options.password, 'Content-Type': 'text/plain' }, body: query + ' FORMAT JSONEachRow', redirect: 'error', signal: AbortSignal.timeout(150_000) }); }
    catch { fail('ClickHouse request failed or timed out'); }
    if (!response.ok || !response.body) { await response.body?.cancel(); fail(`ClickHouse read failed (HTTP ${response.status}, code ${Number(response.headers.get('X-ClickHouse-Exception-Code')) || 0}); check the snapshot and read permissions`); }
    return response.body;
  }
  async *stream(query: string, params: Record<string, string> = {}) {
    const body = await this.request(query, params);
    try { for await (const chunk of body) yield chunk; }
    catch { fail('ClickHouse stream interrupted; the incomplete partition can be retried'); }
    finally { if (!body.locked) await body.cancel().catch(() => {}); }
  }
  async metadata(query: string, params: Record<string, string> = {}): Promise<Record<string, string>[]> {
    const chunks: Uint8Array[] = []; let bytes = 0;
    for await (const chunk of this.stream(query, params)) { bytes += chunk.length; if (bytes > ceLimits.manifestBytes) fail('CE source metadata exceeds limit'); chunks.push(chunk); }
    try { const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); return text.trim() ? text.trim().split('\n').map(line => JSON.parse(line)) : []; }
    catch { fail('ClickHouse returned invalid metadata'); }
  }
  async inspect() {
    const tableRows = await this.metadata('SELECT name, engine, engine_full, sorting_key, partition_key FROM system.tables WHERE database={db:String} AND name IN {tables:Array(String)} ORDER BY name', { db: this.options.database, tables: '[' + ceTables.map(t => `'${t}'`).join(',') + ']' });
    if (tableRows.length !== ceTables.length) fail('CE snapshot must contain events, sessions, and all ten imported-history tables');
    const columns = await this.metadata('SELECT table, name, type FROM system.columns WHERE database={db:String} AND table IN {tables:Array(String)} ORDER BY table, position', { db: this.options.database, tables: '[' + ceTables.map(t => `'${t}'`).join(',') + ']' });
    const tables: CeTable[] = tableRows.map(t => ({ name: t.name!, engine: t.engine!, engineFull: t.engine_full!, sortingKey: t.sorting_key!, partitionKey: t.partition_key!, columns: columns.filter(c => c.table === t.name).map(c => ({ name: c.name!, type: c.type! })) }));
    tables.forEach(validateTable);
    // Detect changed parts, merges, mutations or attached partitions, including equal-count replacements.
    const parts = await this.metadata('SELECT table, name, toString(rows) AS rows, toString(data_version) AS data_version, toString(modification_time) AS modified, toString(hash_of_all_files) AS checksum FROM system.parts WHERE database={db:String} AND table IN {tables:Array(String)} AND active ORDER BY table, name', { db: this.options.database, tables: '[' + ceTables.map(t => `'${t}'`).join(',') + ']' });
    return { tables, fingerprint: sha(canonical({ tables, parts })) };
  }
  async partitions(tables: CeTable[], siteIds: string[]) {
    const result: CePartition[] = [];
    for (const t of tables) {
      const column = timeColumn(t), date = column === 'date' ? 'date' : `toDate(${identifier(column)}, 'UTC')`;
      const rows = await this.metadata(`SELECT toString(site_id) AS siteId, toString(${date}) AS day, toString(count()) AS rows FROM ${identifier(t.name)}${final(t)} WHERE site_id IN {sites:Array(UInt64)} GROUP BY site_id, ${date} ORDER BY site_id, ${date}`, { sites: '[' + siteIds.map(uint64).join(',') + ']' });
      for (const row of rows) result.push({ table: t.name, siteId: row.siteId!, day: row.day!, rows: Number(row.rows) });
      if (result.length > ceLimits.files) fail('Too many CE partitions; export fewer sites per package');
    }
    return result;
  }
  rows(t: CeTable, p: CePartition) {
    const column = timeColumn(t), boundary = column === 'date' ? '{day:Date}' : "toDateTime({day:Date}, 'UTC')";
    // FINAL must see both signs. Never prefilter sign or timestamp (sessions partition on start).
    return this.stream(`SELECT ${ceProjection(t.columns)} FROM ${identifier(t.name)}${final(t)} WHERE site_id={site:UInt64} AND ${identifier(column)} >= ${boundary} AND ${identifier(column)} < ${boundary} + INTERVAL 1 DAY ORDER BY ${[...(t.name === 'sessions_v2' ? ['site_id', 'user_id', 'session_id'] : []), ...t.columns.map(c => c.name)].filter((v, i, a) => a.indexOf(v) === i).map(identifier).join(', ')}`, { site: p.siteId, day: p.day });
  }
}

export class PostgresConfigReader {
  private sql: SQL;
  constructor(url: string) {
    if (![('post' + 'gres:'), ('post' + 'gresql:')].includes(new URL(url).protocol)) fail('Use a PostgreSQL snapshot URL');
    this.sql = new SQL(url, { max: 1, bigint: true, connectionTimeout: 15, idleTimeout: 10 });
  }
  async read(siteIds: string[]): Promise<CeConfig> {
    const scope = '{' + siteIds.map(uint64).join(',') + '}';
    try {
      return await this.sql.begin('ISOLATION LEVEL REPEATABLE READ READ ONLY', async tx => {
        await tx.unsafe("SET LOCAL statement_timeout = '30s'");
        const schema = await tx.unsafe(`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema='public' AND table_name IN (${Object.keys(ceConfigRules).map(t => `'${t}'`).join(',')}) LIMIT 2001`);
        if (schema.length > 2000) fail('CE configuration schema exceeds limit');
        const result: CeConfig = { tables: {}, missingTables: [], missingColumns: {}, rotationRequired: ['accounts: invite or reset password; no password/session/2FA secret copied', 'Google: reauthorize GA4 and Search Console', 'API keys: issue scoped replacements', 'shared links: recreate password and slug; keep private until reviewed', 'team invitations: resend after role review', 'email reports: enable only after recipient review'] };
        let bytes = 0, count = 0;
        for (const [table, rule] of Object.entries(ceConfigRules)) {
          const names = new Set<string>(schema.filter((c: any) => c.table_name === table).map((c: any) => c.column_name));
          if (!names.size) { if (rule.required) fail(`Required CE configuration table missing: ${table}`); result.missingTables.push(table); continue; }
          if (rule.required?.some(name => !names.has(name)) || !names.has('id')) fail(`Required CE configuration columns missing: ${table}`);
          const selected = rule.fields.filter(name => names.has(name));
          result.missingColumns[table] = rule.fields.filter(name => !names.has(name));
          const columns = selected.map(name => `t."${name}"${name === 'id' || name.endsWith('_id') || name === 'inet' ? '::text' : ''} AS "${name}"`).join(', ');
          result.tables[table] = [];
          // Snapshot transaction + stable primary-key order; small pages bound result allocations.
          for (let offset = 0; ; offset += 16) {
            const rows = await tx.unsafe(`SELECT CASE WHEN octet_length(payload) <= ${ceLimits.recordBytes} THEN payload ELSE NULL END AS payload FROM (SELECT row_to_json(r)::text AS payload FROM (SELECT ${columns} FROM public."${table}" t WHERE ${rule.scope} ORDER BY t.id LIMIT 16 OFFSET ${offset}) r) bounded`, [scope]);
            for (const { payload } of rows) {
              if (typeof payload !== 'string') fail('CE configuration record exceeds byte limit');
              bytes += Buffer.byteLength(payload); count++;
              if (bytes > ceLimits.configBytes || count > ceLimits.configRows || Buffer.byteLength(payload) > ceLimits.recordBytes) fail('CE configuration exceeds migration limits');
              result.tables[table]!.push(JSON.parse(payload));
            }
            if (rows.length < 16) break;
          }
        }
        if (result.tables.sites?.length !== siteIds.length) fail('Some selected CE sites are missing from PostgreSQL');
        return result;
      });
    } catch (error) {
      if (error instanceof CeMigrationError) throw error;
      // Driver errors may include credentials, SQL or row contents. Do not surface them.
      fail('PostgreSQL snapshot read failed; check permissions, version and selected sites');
    }
  }
  async close() { await this.sql.close(); }
}
export function ceSource(options: { clickhouse: { url: string; database: string; user: string; password: string }; postgresUrl: string }): CeSource {
  const ch = new ClickHouseReader(options.clickhouse), pg = new PostgresConfigReader(options.postgresUrl);
  return { inspect: () => ch.inspect(), config: ids => pg.read(ids), partitions: (tables, ids) => ch.partitions(tables, ids), rows: (t, p) => ch.rows(t, p), close: () => pg.close() };
}
