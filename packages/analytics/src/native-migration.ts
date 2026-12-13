import type { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { createHash } from 'node:crypto';
import { statfsSync } from 'node:fs';
import { HttpError } from '@evumi/shared';
import { schemas } from '@evumi/imports';
import { applyMutations, validateMutations, MAX_FRAME_BYTES, type NativeMutation } from './native-mutations';

export type MigrationOptions = {
  mode: 'source' | 'receiver'; maxJournalBytes?: number; minFreeBytes?: number;
  /** A baseline snapshot expires after this long WITHOUT progress. Each newly reached chunk position renews it. */
  snapshotIdleMs?: number;
  /** Absolute snapshot lifetime, a safety net far above any expected baseline. Progress never extends it. */
  snapshotMaxMs?: number;
  /** One line per baseline stage; never row values, credentials or endpoints. */
  log?: (line: string) => void;
};
export const SNAPSHOT_IDLE_MS = 600_000, SNAPSHOT_MAX_MS = 86_400_000;
/** Reads the optional snapshot limits. Unset variables keep the defaults; malformed ones fail startup. */
export function migrationLimitsFromEnv(env: Record<string, string | undefined> = process.env): Pick<MigrationOptions, 'snapshotIdleMs' | 'snapshotMaxMs'> {
  // The range is checked here, before a database is opened: an out-of-range value used to pass
  // and fail later inside the store, where a handoff reports only that activation failed.
  const read = (name: string, max: number) => {
    const raw = env[name];
    if (raw === undefined || raw === '') return undefined;
    if (!/^\d{1,12}$/.test(raw)) throw new Error(`${name} must be a whole number of milliseconds`);
    const value = Number(raw);
    if (value < 100 || value > max) throw new Error(`${name} must be between 100 and ${max} milliseconds`);
    return value;
  };
  const snapshotIdleMs = read('EVUMI_MIGRATION_SNAPSHOT_IDLE_MS', 86_400_000), snapshotMaxMs = read('EVUMI_MIGRATION_SNAPSHOT_MAX_MS', 604_800_000);
  return { ...(snapshotIdleMs !== undefined ? { snapshotIdleMs } : {}), ...(snapshotMaxMs !== undefined ? { snapshotMaxMs } : {}) };
}
/** In-memory only: a snapshot is a connection of this process, so its progress dies with it. */
type Baseline = {
  id: string; started: number; idleDeadline: number; hardDeadline: number; lastProgress: number;
  /** Highest chunk position a relay has asked for. Only a later position proves the receiver accepted more. */
  plan: number; offset: number; chunks: number; rows: number; bytes: number; readMs: number;
  /** plan:offset -> rowid of the row just before it, so the next chunk seeks instead of rescanning. */
  seek: Map<string, bigint>;
};
type Column = { name: string; type: string };
type Table = { name: string; columns: Column[]; count: number; fingerprint?: string };
type Plan = { table: string; partition: 'all' | 'history' | 'hot'; count: number };
export type NativeManifest = { version: 1; migrationId: string; teamId: string; cutoff: number; tables: Table[]; plans: Plan[] };
type State = {
  mode: 'source' | 'receiver'; id: string; team: string;
  phase: 'baseline' | 'streaming' | 'invalid' | 'ended'; cursor: number; ack: number;
  bytes: number; ackHash?: string; expires: number; manifest: NativeManifest; offsets: number[]; fingerprints?: Record<string,string>; reason?: string;
};
export type NativeChunk = { migrationId: string; teamId: string; plan: number; offset: number; rows: (string | null)[][]; fingerprint: string; hash: string };
export type NativeFrame = { migrationId: string; teamId: string; cursor: number; payload: string; hash: string };
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
type Row = Record<string, any>;
const q = (name: string) => { if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new HttpError(422,'Invalid native table identifier'); return `"${name}"`; };
const sha = (input: string) => createHash('sha256').update(input).digest('hex');
export const migrationHash = (value: unknown) => sha(JSON.stringify(value));
function fail(message: string, status = 409): never { throw new HttpError(status, message); }
const ident = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(v);
const validFingerprint = (v: unknown): v is string => typeof v === 'string' && /^\d{1,20}$/.test(v) && BigInt(v) <= 18446744073709551615n;
const natural = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const tables = new Set(['schema_migrations','events','sessions','ingest_batches','bot_events','bot_event_detectors','bot_event_crawls',
  'import_manifests','import_files','import_chunks','source_coverage','import_native_precedence',...Object.keys(schemas),
  'ce_manifests','ce_files','ce_chunks','ce_records','dimension_repairs','dimension_repair_rows','clock_repairs','clock_repair_rows']);
const optionalTables: Record<string,string> = {
  dimension_repairs:'id VARCHAR PRIMARY KEY,site_id VARCHAR,digest VARCHAR,receipt JSON,created_at BIGINT',
  dimension_repair_rows:'repair_id VARCHAR,kind VARCHAR,row_id VARCHAR,before_value JSON,PRIMARY KEY(repair_id,kind,row_id)',
  clock_repairs:'id VARCHAR PRIMARY KEY,site_id VARCHAR,window_start BIGINT,window_end BIGINT,offset_ms BIGINT,digest VARCHAR,receipt JSON,created_at BIGINT',
  clock_repair_rows:'repair_id VARCHAR,kind VARCHAR,row_id VARCHAR,before_value JSON,after_value JSON,PRIMARY KEY(repair_id,kind,row_id)',
};
async function rows(c: DuckDBConnection, sql: string, args: any[] = []): Promise<Row[]> {
  return (await c.runAndReadAll(sql,args)).getRowObjectsJson() as Row[];
}
async function tx<T>(c: DuckDBConnection, fn: () => Promise<T>): Promise<T> {
  await c.run('BEGIN');
  try { const result = await fn(); await c.run('COMMIT'); return result; }
  catch (error) { await c.run('ROLLBACK').catch(()=>{}); throw error; }
}
async function schema(c: DuckDBConnection, db: string, name: string): Promise<Column[]> {
  return (await rows(c,`DESCRIBE ${db}.${q(name)}`)).map(r=>({name:r.column_name,type:r.column_type}));
}
async function fingerprint(c: DuckDBConnection, db: string, table: Pick<Table,'name'|'columns'>) {
  const r=(await rows(c,`SELECT count(*)::VARCHAR n,coalesce(bit_xor(hash(${table.columns.map(x=>q(x.name)).join(',')})),0)::VARCHAR fp FROM ${db}.${q(table.name)}`))[0]!;
  return {count:Number(r.n),fingerprint:r.fp as string};
}
function validManifest(input: unknown, team: string, id: string): NativeManifest {
  const m=input as NativeManifest;
  if (!m || m.version!==1 || m.teamId!==team || m.migrationId!==id || !natural(m.cutoff)
    || !Array.isArray(m.tables) || !m.tables.length || m.tables.length>64 || !Array.isArray(m.plans)) fail('Invalid native manifest',422);
  const seen=new Set<string>();
  for (const t of m.tables) {
    if (!tables.has(t.name) || seen.has(t.name) || !natural(t.count) || (t.name==='schema_migrations' ? !validFingerprint(t.fingerprint) : t.fingerprint!==undefined)
      || !Array.isArray(t.columns) || !t.columns.length || t.columns.length>100) fail('Invalid native table manifest',422);
    seen.add(t.name);
    for (const col of t.columns) if (!col || typeof col.name!=='string' || typeof col.type!=='string') fail('Invalid native schema',422);
  }
  const expected=m.tables.flatMap(t=>t.name==='events'?[{table:t.name,partition:'history'},{table:t.name,partition:'hot'}]:[{table:t.name,partition:'all'}]);
  if (m.plans.length!==expected.length) fail('Invalid native partitions',422);
  const keys=new Set<string>();
  for (const p of m.plans) {
    const k=p.table+':'+p.partition;
    if (keys.has(k) || !natural(p.count) || !expected.some(x=>x.table===p.table&&x.partition===p.partition)) fail('Invalid native partitions',422);
    keys.add(k);
  }
  for (const t of m.tables) if (m.plans.filter(p=>p.table===t.name).reduce((n,p)=>n+p.count,0)!==t.count) fail('Partition count mismatch',422);
  return m;
}

/** Called only through the analytics owner's serial gate; never opens another DuckDB instance. */
export class NativeMigration {
  private snapshots=new Map<string,DuckDBConnection>();
  private initialized=new Set<string>();
  private manifests=new Map<string,NativeManifest>();
  private timers=new Map<string,ReturnType<typeof setTimeout>>();
  private baselines=new Map<string,Baseline>();
  readonly pinned=new Set<string>();
  private idleMs:number;
  private maxMs:number;
  constructor(private c:DuckDBConnection,private instance:DuckDBInstance,private dir:string,readonly options:MigrationOptions,
    private enqueue:(fn:()=>Promise<void>)=>Promise<unknown>) {
    this.idleMs=options.snapshotIdleMs??SNAPSHOT_IDLE_MS;this.maxMs=options.snapshotMaxMs??SNAPSHOT_MAX_MS;
    for (const [value,min,max] of [[options.maxJournalBytes??32*1024**2,1024,128*1024**2],[this.idleMs,100,SNAPSHOT_MAX_MS],[this.maxMs,100,7*SNAPSHOT_MAX_MS],[options.minFreeBytes??128*1024**2,0,1024**3]] as const) {
      if (!Number.isSafeInteger(value)||value<min!||value>max!) throw new Error('Invalid migration capacity limit');
    }
  }
  private log(line:string){try{(this.options.log??console.log)('Evumi migration '+line);}catch{/* Logging never fails a migration command. */}}
  /** The earlier of the no-progress deadline and the absolute lifetime. A record from before a restart has neither snapshot nor progress. */
  private deadline(db:string,s:State){const b=this.baselines.get(db);return b&&b.id===s.id?Math.min(b.idleDeadline,b.hardDeadline):s.expires;}
  private arm(db:string,id:string){
    const b=this.baselines.get(db);if(!b||b.id!==id)return;
    clearTimeout(this.timers.get(db));
    const timer=setTimeout(()=>{void this.enqueue(async()=>{
      const current=this.baselines.get(db);if(!current||current.id!==id)return;
      // Progress recorded while this callback waited for the owner's serial gate re-armed the timer.
      if(Date.now()<Math.min(current.idleDeadline,current.hardDeadline)){this.arm(db,id);return;}
      const s=await this.state(db);
      if(s?.id===id&&s.phase==='baseline'){s.phase='invalid';s.reason=this.expiry(current);await this.save(db,s);this.log(`baseline expired team=${s.team} ${this.summary(current)}`);}
      this.closeSnapshot(db);
    }).catch(()=>{});},Math.max(0,Math.min(b.idleDeadline,b.hardDeadline)-Date.now()));
    timer.unref();this.timers.set(db,timer);
  }
  private expiry(b:Baseline){
    return Date.now()>=b.hardDeadline?'Baseline expired: absolute snapshot lifetime reached; start a new migration'
      :'Baseline expired: no baseline progress within the idle window; start a new migration';
  }
  private summary(b:Baseline){
    const now=Date.now();
    return `elapsedMs=${now-b.started} idleMs=${now-b.lastProgress} chunks=${b.chunks} rows=${b.rows} bytes=${b.bytes} readMs=${Math.round(b.readMs)} plan=${b.plan} offset=${b.offset}`;
  }
  async initialize(db:string) {
    if(this.initialized.has(db))return;
    await this.c.run(`CREATE TABLE IF NOT EXISTS ${db}.evumi_migration_state(slot INTEGER PRIMARY KEY,value VARCHAR NOT NULL);
      CREATE TABLE IF NOT EXISTS ${db}.evumi_migration_journal(cursor BIGINT PRIMARY KEY,payload VARCHAR NOT NULL,hash VARCHAR NOT NULL);
      CREATE TABLE IF NOT EXISTS ${db}.evumi_migration_chunks(plan INTEGER,row_offset BIGINT,hash VARCHAR NOT NULL,PRIMARY KEY(plan,row_offset));
      CREATE TABLE IF NOT EXISTS ${db}.evumi_migration_applied(cursor BIGINT PRIMARY KEY,hash VARCHAR NOT NULL);`);
    const state=await this.state(db);
    if(state&&state.mode!==this.options.mode&&state.phase!=='ended') fail('Migration owner mode changed; use a separate receiver directory');
    if(state?.mode==='source'&&state.phase==='baseline') {
      state.phase='invalid';state.reason='Source restarted before baseline was completed';await this.save(db,state);
    }
    this.initialized.add(db);
  }
  private async state(db:string):Promise<State|undefined> {
    const r=(await rows(this.c,`SELECT value FROM ${db}.evumi_migration_state WHERE slot=1`))[0];
    if(!r)return undefined;
    const state=JSON.parse(r.value) as State;
    if(state.manifest)return state; // Accept metadata from an interrupted prerelease rehearsal.
    let manifest=this.manifests.get(db);
    if(manifest?.migrationId!==state.id){
      const saved=(await rows(this.c,`SELECT value FROM ${db}.evumi_migration_state WHERE slot=0`))[0];
      if(!saved)fail('Native migration manifest is missing');
      manifest=JSON.parse(saved!.value) as NativeManifest;
      if(manifest.migrationId!==state.id)fail('Native migration manifest identity mismatch');
      this.cacheManifest(db,manifest);
    }
    return {...state,manifest:manifest!};
  }
  private cacheManifest(db:string,manifest:NativeManifest){
    this.manifests.delete(db);this.manifests.set(db,manifest);
    if(this.manifests.size>32)this.manifests.delete(this.manifests.keys().next().value!);
  }
  private async save(db:string,s:State) {
    const {manifest,...runtime}=s;
    // A pinned MVCC snapshot retains old state versions. Rewriting the full schema
    // per ingest batch amplifies WAL and retained memory; keep it in an unchanged row.
    await this.c.run(`INSERT INTO ${db}.evumi_migration_state VALUES (0,?) ON CONFLICT(slot) DO UPDATE SET value=excluded.value WHERE evumi_migration_state.value<>excluded.value`,[JSON.stringify(manifest)]);
    await this.c.run(`INSERT INTO ${db}.evumi_migration_state VALUES (1,?) ON CONFLICT(slot) DO UPDATE SET value=excluded.value`,[JSON.stringify(runtime)]);
    this.cacheManifest(db,manifest);
  }
  private async require(db:string,id:string) {
    const s=await this.state(db);if(!s||s.id!==id)fail('Migration identity not found',404);return s!;
  }
  private active(s:State) {if(!['baseline','streaming'].includes(s.phase)) fail(s.reason||'Migration is not active');}
  async fence(db:string) {
    if(this.options.mode==='receiver')fail('Migration receiver does not accept application mutations');
    const s=await this.state(db);if(s&&['baseline','streaming'].includes(s.phase))fail('Administrative analytics mutations are fenced during native migration');
  }
  async capturing(db:string) {
    if(this.options.mode==='receiver')fail('Migration receiver does not accept ingestion');
    const s=await this.state(db);return !!s&&['baseline','streaming'].includes(s.phase);
  }
  /** Journal and source data commit in the caller's SAME team transaction. Capacity failure invalidates migration, never drops accepted ingestion. */
  async append(db:string, mutations:NativeMutation[]) {
    const s=await this.state(db);if(!s||!['baseline','streaming'].includes(s.phase))return;
    const payload=JSON.stringify(mutations),bytes=Buffer.byteLength(payload);
    const disk=statfsSync(this.dir);
    if(bytes>MAX_FRAME_BYTES || s.bytes+bytes>(this.options.maxJournalBytes??32*1024**2)
      || disk.bavail*disk.bsize<(this.options.minFreeBytes??128*1024**2) || (s.phase==='baseline'&&Date.now()>this.deadline(db,s))) {
      this.log(`invalidated team=${s.team} phase=${s.phase} journalBytes=${s.bytes} frameBytes=${bytes} cursor=${s.cursor} ack=${s.ack}`);
      s.phase='invalid';s.reason='Migration capacity or baseline lifetime exceeded; restart from a new baseline';
      await this.save(db,s);setImmediate(()=>{void this.enqueue(async()=>{if((await this.state(db))?.id===s.id)this.closeSnapshot(db);}).catch(()=>{});});return;
    }
    try { validateMutations(mutations); } catch {
      s.phase='invalid';s.reason='Unsupported source mutation; migration requires a new baseline';await this.save(db,s);return;
    }
    s.cursor++;s.bytes+=bytes;
    await this.c.run(`INSERT INTO ${db}.evumi_migration_journal VALUES (?,?,?)`,[s.cursor,payload,sha(payload)]);
    await this.save(db,s);
  }
  private closeSnapshot(db:string) {
    clearTimeout(this.timers.get(db));this.timers.delete(db);
    this.snapshots.get(db)?.closeSync();this.snapshots.delete(db);this.pinned.delete(db);this.baselines.delete(db);
  }
  async sourceStart(db:string,team:string,id:string,cutoff:number) {
    if(!ident(team)||!ident(id)||!natural(cutoff))fail('Invalid migration identity or cutoff',422);
    const old=await this.state(db);
    if(old?.id===id) {this.active(old);if(old.manifest.cutoff!==cutoff)fail('Baseline cutoff changed');return old.manifest;}
    if(old&&['baseline','streaming'].includes(old.phase))fail('Another migration is active');
    this.closeSnapshot(db);
    // Starting new IDs never silently overwrites a partially restored receiver.
    await tx(this.c,async()=>{await this.c.run(`DELETE FROM ${db}.evumi_migration_journal`);await this.c.run(`DELETE FROM ${db}.evumi_migration_state`);});
    const reader=await this.instance.connect();this.pinned.add(db);const started=Date.now();
    try {
      await reader.run('BEGIN');
      const names=(await rows(reader,`SELECT table_name FROM information_schema.tables WHERE table_catalog=? AND table_schema='main' AND table_type='BASE TABLE' ORDER BY table_name`,[db]))
        .map(r=>r.table_name as string).filter(n=>!n.startsWith('evumi_migration_'));
      if(names.includes('cold_partitions'))fail('Team has cold Parquet partitions; native table-only migration does not transfer cold Parquet files');
      if(names.some(n=>!tables.has(n)))fail('Unsupported source table; migration must preserve every native table');
      const manifest:NativeManifest={version:1,migrationId:id,teamId:team,cutoff,tables:[],plans:[]};
      for(const name of names) {
        const table={name,columns:await schema(reader,db,name)};
        // Hash large native rows only in bounded chunks, so startup does not scan all payloads under the ingestion gate.
        const summary=name==='schema_migrations'?await fingerprint(reader,db,table):{count:Number((await rows(reader,`SELECT count(*) n FROM ${db}.${q(name)}`))[0]!.n)};
        const t={...table,...summary};manifest.tables.push(t);
        if(name==='events') {
          const n=Number((await rows(reader,`SELECT count(*) n FROM ${db}.events WHERE received_at<?`,[BigInt(cutoff)]))[0]!.n);
          manifest.plans.push({table:name,partition:'history',count:n},{table:name,partition:'hot',count:t.count-n});
        } else manifest.plans.push({table:name,partition:'all',count:t.count});
      }
      manifest.plans.sort((a,b)=>(a.partition==='history'?-1:a.partition==='hot'?1:0)-(b.partition==='history'?-1:b.partition==='hot'?1:0));
      // The persisted value is the absolute lifetime. The no-progress deadline lives with the snapshot in memory,
      // so renewing it never rewrites state under the pinned snapshot.
      const now=Date.now(),expires=now+this.maxMs;
      await this.save(db,{mode:'source',id,team,phase:'baseline',cursor:0,ack:0,bytes:0,expires,manifest,offsets:[]});
      this.snapshots.set(db,reader);
      this.baselines.set(db,{id,started,idleDeadline:now+this.idleMs,hardDeadline:expires,lastProgress:now,plan:-1,offset:0,chunks:0,rows:0,bytes:0,readMs:0,seek:new Map()});
      this.arm(db,id);
      this.log(`baseline started team=${team} tables=${manifest.tables.length} rows=${manifest.tables.reduce((n,t)=>n+t.count,0)} manifestMs=${now-started} idleWindowMs=${this.idleMs} maxLifetimeMs=${this.maxMs}`);
      return manifest;
    }catch(error){reader.closeSync();this.pinned.delete(db);throw error;}
  }
  async sourceChunk(db:string,id:string,planIndex:number,offset:number,limit=1024):Promise<NativeChunk> {
    const s=await this.require(db,id);this.active(s);
    const reader=this.snapshots.get(db),plan=s.manifest.plans[planIndex],progress=this.baselines.get(db);
    if(s.phase!=='baseline'||!reader||!progress||progress.id!==id||Date.now()>this.deadline(db,s))fail('Baseline snapshot unavailable; start a new migration');
    if(!natural(planIndex)||!plan||!natural(offset)||offset>plan.count||!natural(limit)||limit<1||limit>8192)fail('Invalid snapshot chunk position',422);
    const table=s.manifest.tables.find(t=>t.name===plan.table)!,at=performance.now();
    const filters=plan.partition==='all'?[]:[`received_at${plan.partition==='history'?'<':'>='}?`],args:(bigint|number)[]=plan.partition==='all'?[]:[BigInt(s.manifest.cutoff)];
    // The snapshot fixes rowid order, so the rows after a known rowid are exactly the rows from that offset on.
    // Seeking keeps every chunk proportional to its own size; OFFSET rescans the table for each chunk.
    const after=offset===0?undefined:progress!.seek.get(planIndex+':'+offset);
    if(after!==undefined){filters.push('rowid>?');args.push(after);}
    const data=(await rows(reader!,`SELECT [${table.columns.map(c=>`${q(c.name)}::VARCHAR`).join(',')}] AS cells,hash(${table.columns.map(c=>q(c.name)).join(',')})::VARCHAR fp,rowid::VARCHAR AS rid FROM ${db}.${q(table.name)}${filters.length?' WHERE '+filters.join(' AND '):''} ORDER BY rowid LIMIT ?${after===undefined&&offset>0?' OFFSET ?':''}`,
      [...args,limit,...(after===undefined&&offset>0?[offset]:[])]));
    const body={migrationId:id,teamId:s.team,plan:planIndex,offset,rows:data.map(r=>r.cells as (string|null)[]),fingerprint:'0'};
    const seal=()=>{body.fingerprint=data.slice(0,body.rows.length).reduce((fp,r)=>fp^BigInt(r.fp),0n).toString();return JSON.stringify(body);};
    // Size and hash both cover the final body, fingerprint included, exactly as the receiver checks it.
    let text=seal();
    while(Buffer.byteLength(text)>MAX_CHUNK_BYTES&&body.rows.length>1){body.rows.splice(Math.ceil(body.rows.length/2));text=seal();}
    if(Buffer.byteLength(text)>MAX_CHUNK_BYTES)fail('Source row exceeds migration chunk size',413);
    const b=progress!,now=Date.now();
    if(body.rows.length){
      b.seek.set(planIndex+':'+(offset+body.rows.length),BigInt(data[body.rows.length-1]!.rid));
      // A retried or resumed request still finds its position; older ones are never asked for again.
      while(b.seek.size>4)b.seek.delete(b.seek.keys().next().value!);
    }
    // A relay only moves to a later position after the receiver durably accepted everything before it.
    if(planIndex>b.plan||(planIndex===b.plan&&offset>b.offset)){
      b.plan=planIndex;b.offset=offset;b.lastProgress=now;b.idleDeadline=now+this.idleMs;this.arm(db,id);
    }
    b.chunks++;b.rows+=body.rows.length;b.bytes+=Buffer.byteLength(text);b.readMs+=performance.now()-at;
    return {...body,hash:sha(text)};
  }
  async sourceSeal(db:string,id:string,manifestHash:string) {
    const s=await this.require(db,id);this.active(s);
    if(migrationHash(s.manifest)!==manifestHash)fail('Manifest acknowledgement mismatch');
    if(s.phase==='baseline'&&(!this.snapshots.has(db)||Date.now()>this.deadline(db,s)))fail('Source baseline no longer available');
    const b=this.baselines.get(db);
    if(s.phase==='baseline'&&b)this.log(`baseline sealed team=${s.team} ${this.summary(b)} journalBytes=${s.bytes} cursor=${s.cursor}`);
    s.phase='streaming';await this.save(db,s);this.closeSnapshot(db);return this.status(db,id);
  }
  async readFrames(db:string,id:string,after:number,limit=8) {
    const s=await this.require(db,id);this.active(s);
    if(!natural(after)||after<s.ack||after>s.cursor||!natural(limit)||limit<1||limit>32)fail('Invalid delta cursor');
    const found=await rows(this.c,`SELECT cursor,payload,hash FROM ${db}.evumi_migration_journal WHERE cursor>? ORDER BY cursor LIMIT ?`,[after,limit]);
    const out:NativeFrame[]=[];let size=0;
    for(const r of found){size+=Buffer.byteLength(r.payload);if(out.length&&size>MAX_FRAME_BYTES)break;out.push({migrationId:id,teamId:s.team,cursor:Number(r.cursor),payload:r.payload,hash:r.hash});}
    return {frames:out,tail:s.cursor,phase:s.phase};
  }
  async acknowledge(db:string,id:string,cursor:number,hash:string) {
    return tx(this.c,async()=>{
      const s=await this.require(db,id);this.active(s);if(!natural(cursor)||cursor<s.ack||cursor>s.cursor)fail('Invalid acknowledgement');
      if(cursor===s.ack){if(cursor>0&&hash!==s.ackHash)fail('Acknowledgement hash mismatch');return {ack:s.ack};}
      const r=(await rows(this.c,`SELECT hash FROM ${db}.evumi_migration_journal WHERE cursor=?`,[cursor]))[0];
      if(!r||r.hash!==hash)fail('Acknowledgement hash mismatch');
      const removed=Number((await rows(this.c,`SELECT coalesce(sum(octet_length(encode(payload))),0) n FROM ${db}.evumi_migration_journal WHERE cursor<=?`,[cursor]))[0]!.n);
      await this.c.run(`DELETE FROM ${db}.evumi_migration_journal WHERE cursor<=?`,[cursor]);s.ack=cursor;s.ackHash=hash;s.bytes=Math.max(0,s.bytes-removed);await this.save(db,s);return {ack:s.ack};
    });
  }
  async receiveStart(db:string,team:string,id:string,input:unknown) {
    const manifest=validManifest(input,team,id),old=await this.state(db);
    if(old){if(old.id!==id||migrationHash(old.manifest)!==migrationHash(manifest))fail('Receiver already belongs to another baseline');return this.status(db,id);}
    const existing=(await rows(this.c,`SELECT table_name FROM information_schema.tables WHERE table_catalog=? AND table_schema='main' AND table_type='BASE TABLE'`,[db])).map(r=>r.table_name as string).filter(n=>!n.startsWith('evumi_migration_'));
    if(existing.some(n=>!manifest.tables.some(t=>t.name===n)))fail('Receiver schema differs from source');
    for(const t of manifest.tables){
      if(!existing.includes(t.name)) {if(!optionalTables[t.name])fail('Unsupported source schema');await this.c.run(`CREATE TABLE ${db}.${q(t.name)} (${optionalTables[t.name]})`);}
      if(JSON.stringify(await schema(this.c,db,t.name))!==JSON.stringify(t.columns))fail('Native column schema mismatch');
      const actual=await fingerprint(this.c,db,t);
      if(t.name==='schema_migrations') {if(actual.count!==t.count||actual.fingerprint!==t.fingerprint)fail('Native schema version mismatch');}
      else if(actual.count!==0)fail('Receiver must be empty; refusing to overwrite existing data');
    }
    const offsets=manifest.plans.map(p=>p.table==='schema_migrations'?p.count:0);
    await this.save(db,{mode:'receiver',id,team,phase:'baseline',cursor:0,ack:0,bytes:0,expires:0,manifest,offsets,fingerprints:Object.fromEntries(manifest.tables.map(t=>[t.name,t.fingerprint??'0']))});return this.status(db,id);
  }
  async receiveChunk(db:string,id:string,input:unknown) {
    const b=input as NativeChunk,s=await this.require(db,id);
    if(s.phase!=='baseline'||!b||b.migrationId!==id||b.teamId!==s.team||!natural(b.plan)||!natural(b.offset)||!validFingerprint(b.fingerprint)||!Array.isArray(b.rows)||!b.rows.length||b.rows.length>8192)fail('Invalid baseline chunk',422);
    const plan=s.manifest.plans[b.plan],table=s.manifest.tables.find(t=>t.name===plan?.table);
    if(!plan||!table||table.name==='schema_migrations'||b.offset+b.rows.length>plan.count)fail('Chunk outside manifest',422);
    const text=JSON.stringify({migrationId:id,teamId:s.team,plan:b.plan,offset:b.offset,rows:b.rows,fingerprint:b.fingerprint});
    if(Buffer.byteLength(text)>MAX_CHUNK_BYTES||sha(text)!==b.hash)fail('Snapshot checksum mismatch',422);
    for(const row of b.rows)if(!Array.isArray(row)||row.length!==table.columns.length||row.some(v=>v!==null&&typeof v!=='string'))fail('Invalid snapshot cells',422);
    return tx(this.c,async()=>{
      const old=(await rows(this.c,`SELECT hash FROM ${db}.evumi_migration_chunks WHERE plan=? AND row_offset=?`,[b.plan,b.offset]))[0];
      if(old){if(old.hash!==b.hash)fail('Snapshot replay content changed');return {offset:s.offsets[b.plan],duplicate:true};}
      if(s.offsets[b.plan]!==b.offset)fail('Snapshot chunk gap');
      // Types and identifiers came from the receiver's verified local schema, not executable client input.
      await this.c.run(`INSERT INTO ${db}.${q(table.name)} (${table.columns.map(c=>q(c.name)).join(',')}) SELECT ${table.columns.map((c,i)=>`r[${i+1}]::${c.type}`).join(',')} FROM (SELECT unnest(from_json(?, '[ ["VARCHAR"] ]')) r)`,[JSON.stringify(b.rows)]);
      await this.c.run(`INSERT INTO ${db}.evumi_migration_chunks VALUES (?,?,?)`,[b.plan,b.offset,b.hash]);
      s.fingerprints![table.name]=(BigInt(s.fingerprints![table.name]!)^BigInt(b.fingerprint)).toString();
      s.offsets[b.plan]=b.offset+b.rows.length;await this.save(db,s);return {offset:s.offsets[b.plan],duplicate:false};
    });
  }
  async receiveSeal(db:string,id:string) {
    const s=await this.require(db,id);
    if(s.phase==='streaming')return {manifestHash:migrationHash(s.manifest)};
    if(s.phase!=='baseline'||s.manifest.plans.some((p,i)=>s.offsets[i]!==p.count))fail('Baseline has missing chunks');
    for(const t of s.manifest.tables) {
      const actual=await fingerprint(this.c,db,t);
      if(actual.count!==t.count||actual.fingerprint!==s.fingerprints?.[t.name])fail('Native baseline fingerprint mismatch');
    }
    s.phase='streaming';await this.save(db,s);return {manifestHash:migrationHash(s.manifest)};
  }
  async apply(db:string,id:string,input:unknown) {
    const result=await this.applyMany(db,id,[input]);return {cursor:result.cursor,duplicate:result.applied===0};
  }
  async applyMany(db:string,id:string,input:unknown) {
    const s=await this.require(db,id);
    if(s.phase!=='streaming'||!Array.isArray(input)||!input.length||input.length>32)fail('Invalid delta group',422);
    let size=0;
    const frames=input.map(value=>{
      const f=value as NativeFrame;
      if(!f||f.migrationId!==id||f.teamId!==s.team||!natural(f.cursor)||typeof f.payload!=='string'
        ||(size+=Buffer.byteLength(f.payload))>MAX_FRAME_BYTES||sha(f.payload)!==f.hash)fail('Invalid delta frame',422);
      let parsed:unknown;try{parsed=JSON.parse(f.payload);}catch{fail('Invalid delta encoding',422);}
      return {frame:f,mutations:validateMutations(parsed)};
    });
    return tx(this.c,async()=>{
      let applied=0;
      for(const {frame:f,mutations} of frames){
        const old=(await rows(this.c,`SELECT hash FROM ${db}.evumi_migration_applied WHERE cursor=?`,[f.cursor]))[0];
        if(old){if(old.hash!==f.hash)fail('Delta cursor content changed');continue;}
        if(f.cursor!==s.cursor+1)fail('Delta cursor gap');
        await applyMutations(this.c,db,mutations);
        await this.c.run(`INSERT INTO ${db}.evumi_migration_applied VALUES (?,?)`,[f.cursor,f.hash]);
        s.cursor=f.cursor;applied++;
      }
      await this.save(db,s);return {cursor:s.cursor,applied};
    });
  }
  async status(db:string,id:string) {
    const s=await this.require(db,id);const cursorHash=s.mode==='receiver'&&s.cursor>0?(await rows(this.c,`SELECT hash FROM ${db}.evumi_migration_applied WHERE cursor=?`,[s.cursor]))[0]?.hash:undefined;
    const b=this.baselines.get(db),now=Date.now();
    // Source only, while its snapshot is open: what an operator needs to tell a slow baseline from a stalled one.
    const baseline=b&&b.id===s.id?{elapsedMs:now-b.started,sinceProgressMs:now-b.lastProgress,idleRemainingMs:Math.max(0,b.idleDeadline-now),lifetimeRemainingMs:Math.max(0,b.hardDeadline-now),
      plan:b.plan,offset:b.offset,chunks:b.chunks,rows:b.rows,bytes:b.bytes,readMs:Math.round(b.readMs)}:undefined;
    return {cursorHash,mode:s.mode,migrationId:s.id,teamId:s.team,phase:s.phase,cursor:s.cursor,ack:s.ack,journalBytes:s.bytes,offsets:s.offsets,reason:s.reason,manifest:s.manifest,baseline};
  }
  async fingerprints(db:string,id:string) {
    const s=await this.require(db,id);this.active(s);const result:Record<string,unknown>={};
    for(const t of s.manifest.tables)result[t.name]=await fingerprint(this.c,db,t);
    return {cursor:s.cursor,tables:result};
  }
  async end(db:string,id:string,cursor?:number) {
    const s=await this.require(db,id);
    if(s.mode==='receiver'&&(!['streaming','ended'].includes(s.phase)||cursor!==s.cursor))fail('Receiver finalization requires a complete baseline and its exact durable cursor');
    s.phase='ended';await this.save(db,s);this.closeSnapshot(db);return {phase:s.phase};
  }
  close(){for(const db of this.snapshots.keys())this.closeSnapshot(db);}
}
