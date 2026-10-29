/** Experimental owner-process snapshot + committed-mutation journal rehearsal.
 * No HTTP routes or production hooks are installed. All databases are disposable copies.
 * Run explicitly: EVUMI_MIGRATION_REHEARSAL=1 bun tests/integration/native-migration-rehearsal.ts
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from 'bun:sqlite';
import type { DuckDBConnection, DuckDBInstance } from '../../packages/analytics/node_modules/@duckdb/node-api';
import { AnalyticsStore } from '../../packages/analytics/src/index';
import type { IngestBatch, Receipt, ReportRequest } from '@evumi/shared';

const quote = (s: string) => '"' + s.replaceAll('"', '""') + '"';
const literal = (s: string) => "'" + s.replaceAll("'", "''") + "'";
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const log = (stage: string, extra: object = {}) => console.log(JSON.stringify({ stage, ...extra }));
type Frame = { cursor: number; payload: string; hash: string };
type Schema = { name: string; columns: string[]; count: number; ddl: string };
type Owner = { connection: DuckDBConnection; instance: DuckDBInstance; serial<T>(fn: () => Promise<T>): Promise<T>; catalog(team: string): Promise<string> };
type Mutation = { sql: string; values: any[] };
const encode = (value: unknown) => JSON.stringify(value, (_, v) => typeof v === 'bigint' ? { $bigint: String(v) } : v);
const decode = (value: string) => JSON.parse(value, (_, v) => v && typeof v === 'object' && Object.keys(v).length === 1 && '$bigint' in v ? BigInt(v.$bigint) : v);
// Floating aggregates can differ at machine epsilon after Parquet changes row order.
// Integer counts and native table fingerprints still require exact equality.
function sameReport(a: any, b: any, path = 'report') {
  if (typeof a === 'number' && typeof b === 'number' && (!Number.isInteger(a) || !Number.isInteger(b))) {
    assert(Math.abs(a-b) <= Number.EPSILON * 16 * Math.max(1, Math.abs(a), Math.abs(b)), path);
  } else if (a && b && typeof a === 'object' && typeof b === 'object') {
    assert.deepEqual(Object.keys(a), Object.keys(b), path);
    for (const key of Object.keys(a)) sameReport(a[key], b[key], path+'.'+key);
  } else assert.deepEqual(a,b,path);
}
async function rows(c: DuckDBConnection, sql: string, values?: any[]): Promise<any[]> {
  return (await c.runAndReadAll(sql, values)).getRowObjectsJson() as any[];
}
const internal = (s: AnalyticsStore) => s as unknown as Owner;
const isolated = async (dir: string) => AnalyticsStore.open(dir, { memoryLimit: '192MB', threads: 1, maxAttached: 8 });

// This transaction hook is a fixture adapter, not a shipped replication feature.
// It records the source-derived mutation statements in the ingestion transaction.
// Replaying receipts alone would generate different random session identities.
class Capture {
  private current?: IngestBatch;
  private mutations: Mutation[] = [];
  failCommit = false;
  constructor(readonly store: AnalyticsStore, readonly db: string) {}
  async install() {
    const owner = internal(this.store), c = owner.connection as DuckDBConnection;
    await owner.serial(() => c.run(`CREATE TABLE IF NOT EXISTS ${this.db}.rehearsal_journal (
      cursor BIGINT PRIMARY KEY, payload VARCHAR NOT NULL, hash VARCHAR NOT NULL)`));
    const original = c.run.bind(c);
    c.run = async (sql: string, values?: any, types?: any) => {
      if (this.current && /^(INSERT|UPDATE|DELETE)\s/i.test(sql.trim())) {
        assert(sql.includes(this.db+'.'), 'Unexpected fixture mutation scope');
        this.mutations.push({sql:sql.replaceAll(this.db+'.','__SOURCE__.'),values:values || []});
      }
      if (this.current && sql === 'COMMIT') {
        const payload = encode({ mutations: this.mutations });
        await original(`INSERT INTO ${this.db}.rehearsal_journal
          SELECT COALESCE(MAX(cursor),0)+1,?,? FROM ${this.db}.rehearsal_journal`, [payload, sha(payload)]);
        if (this.failCommit) { this.failCommit=false; throw new Error('Injected source transaction rollback'); }
      }
      return original(sql, values, types);
    };
  }
  async ingest(batch: IngestBatch) {
    assert(!this.current, 'The fixture has one source producer');
    this.current = structuredClone(batch); this.mutations = [];
    try { return await this.store.ingest(batch); } finally { this.current = undefined; }
  }
  async tail() {
    const o = internal(this.store);
    return o.serial(async () => Number((await rows(o.connection, `SELECT COALESCE(MAX(cursor),0) n FROM ${this.db}.rehearsal_journal`))[0].n));
  }
  async read(after: number, limit = 16): Promise<Frame[]> {
    const o = internal(this.store);
    return o.serial(async () => (await rows(o.connection, `SELECT * FROM ${this.db}.rehearsal_journal WHERE cursor>? ORDER BY cursor LIMIT ?`, [after, limit]))
      .map(r => ({ cursor: Number(r.cursor), payload: r.payload, hash: r.hash })));
  }
}

class Receiver {
  readonly meta: Database;
  constructor(readonly store: AnalyticsStore, readonly db: string, file: string, readonly sourceID: string, baseline: number) {
    this.meta = new Database(file);
    this.meta.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS state(source TEXT PRIMARY KEY, cursor INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS receipts(source TEXT,cursor INTEGER,hash TEXT,state TEXT,PRIMARY KEY(source,cursor));`);
    this.meta.query('INSERT OR IGNORE INTO state VALUES (?,?)').run(sourceID, baseline);
  }
  cursor() { return (this.meta.query('SELECT cursor FROM state WHERE source=?').get(this.sourceID) as any).cursor as number; }
  async initialize() {
    const o=internal(this.store);
    await o.serial(async()=>{
      await o.connection.run(`CREATE TABLE IF NOT EXISTS ${this.db}.rehearsal_applied (source VARCHAR,cursor BIGINT,hash VARCHAR,PRIMARY KEY(source,cursor))`);
      await o.connection.run(`CREATE TABLE IF NOT EXISTS ${this.db}.rehearsal_chunks (id VARCHAR PRIMARY KEY,hash VARCHAR)`);
    });
  }
  async apply(frame: Frame, failAfterData = false) {
    assert.equal(sha(frame.payload), frame.hash, 'Delta checksum mismatch');
    const old = this.meta.query('SELECT hash,state FROM receipts WHERE source=? AND cursor=?').get(this.sourceID, frame.cursor) as any;
    if (old) assert.equal(old.hash, frame.hash, 'Cursor content changed');
    if (frame.cursor <= this.cursor()) { assert.equal(old?.state, 'applied', 'Unknown replay'); return; }
    assert.equal(frame.cursor, this.cursor() + 1, 'Delta gap');
    this.meta.query("INSERT OR IGNORE INTO receipts VALUES (?,?,?,'pending')").run(this.sourceID, frame.cursor, frame.hash);
    const { mutations } = decode(frame.payload) as {mutations:Mutation[]};
    const o = internal(this.store);
    // Trusted local fixture SQL only. This adapter must never become a network API.
    // Production replication needs typed, validated mutation records instead.
    await o.serial(async()=>{
      const applied=await rows(o.connection,`SELECT hash FROM ${this.db}.rehearsal_applied WHERE source=? AND cursor=?`,[this.sourceID,frame.cursor]);
      if(applied.length){assert.equal(applied[0].hash,frame.hash);return;}
      await o.connection.run('BEGIN');
      try{
        for(const mutation of mutations){
          assert(/^(INSERT|UPDATE|DELETE)\s/i.test(mutation.sql.trim()));
          await o.connection.run(mutation.sql.replaceAll('__SOURCE__.',this.db+'.'),mutation.values);
        }
        await o.connection.run(`INSERT INTO ${this.db}.rehearsal_applied VALUES (?,?,?)`,[this.sourceID,frame.cursor,frame.hash]);
        await o.connection.run('COMMIT');
      }catch(e){await o.connection.run('ROLLBACK');throw e;}
    });
    if (failAfterData) throw new Error('Injected receiver crash after data commit');
    this.meta.transaction(() => {
      this.meta.query("UPDATE receipts SET state='applied' WHERE source=? AND cursor=?").run(this.sourceID, frame.cursor);
      this.meta.query('UPDATE state SET cursor=? WHERE source=?').run(frame.cursor, this.sourceID);
    })();
  }
  close() { this.meta.close(); }
}

async function snapshot(source: AnalyticsStore, db: string) {
  const o = internal(source), c: DuckDBConnection = await o.instance.connect();
  // A second connection belongs to the same owner instance. Every operation still
  // passes its serial gate, while the read transaction keeps a stable MVCC snapshot.
  return o.serial(async () => {
    await c.run('BEGIN TRANSACTION');
    const cursor = Number((await rows(c, `SELECT COALESCE(MAX(cursor),0) n FROM ${db}.rehearsal_journal`))[0].n);
    const tables = (await rows(c, "SELECT table_name FROM information_schema.tables WHERE table_catalog=? AND table_schema='main' AND table_type='BASE TABLE' AND table_name!='rehearsal_journal' ORDER BY table_name", [db])).map(r => r.table_name as string);
    const schema: Schema[] = [];
    for (const name of tables) {
      const columns = (await rows(c, `DESCRIBE ${db}.${quote(name)}`)).map(r => r.column_name as string);
      const count = Number((await rows(c, `SELECT count(*) n FROM ${db}.${quote(name)}`))[0].n);
      const ddl=(await rows(c,'SELECT sql FROM duckdb_tables() WHERE database_name=? AND table_name=?',[db,name]))[0].sql as string;
      schema.push({ name, columns, count, ddl });
    }
    return { c, cursor, schema };
  });
}

async function fingerprints(store: AnalyticsStore, db: string, schema: Schema[]) {
  const o = internal(store), result: Record<string, unknown> = {};
  for (const table of schema) result[table.name] = await o.serial(async () => (await rows(o.connection,
    `SELECT count(*) n,bit_xor(hash(${table.columns.map(quote).join(',')})) fingerprint FROM ${db}.${quote(table.name)}`))[0]);
  return result;
}

export async function rehearse() {
  assert.equal(process.env.EVUMI_MIGRATION_REHEARSAL, '1', 'Explicit isolated-rehearsal flag required');
  const root = mkdtempSync(join(process.env.EVUMI_REHEARSAL_OUTPUT || tmpdir(), 'evumi-native-stream-'));
  const sourceDir = join(root, 'source'), targetDir = join(root, 'target'), spool = join(root, 'spool');
  mkdirSync(sourceDir); mkdirSync(targetDir); mkdirSync(spool);
  const historical = process.env.EVUMI_REHEARSAL_SNAPSHOT;
  const seedCount = Number(process.env.EVUMI_REHEARSAL_SEED_EVENTS || 4096);
  const liveBatchSize = Number(process.env.EVUMI_REHEARSAL_LIVE_BATCH || 32);
  const chunkRows = Number(process.env.EVUMI_REHEARSAL_CHUNK_ROWS || 8192);
  assert(Number.isInteger(seedCount) && seedCount >= 128 && seedCount <= 1_000_000);
  assert(Number.isInteger(liveBatchSize) && liveBatchSize >= 1 && liveBatchSize <= 128);
  assert(Number.isInteger(chunkRows) && chunkRows >= 128 && chunkRows <= 8192);
  let team = 'migration-fixture-team';
  if (historical) {
    assert(existsSync(join(historical, 'control.sqlite')) && existsSync(join(historical, 'analytics')));
    cpSync(join(historical, 'analytics'), sourceDir, { recursive: true });
    const control = new Database(join(historical, 'control.sqlite'), { readonly: true });
    team = (control.query('SELECT team_id FROM sites ORDER BY id LIMIT 1').get() as any).team_id; control.close();
  }
  let source = await isolated(sourceDir), target = await isolated(targetDir);
  let capture: Capture | undefined, receiver: Receiver | undefined;
  let reader: DuckDBConnection | undefined, stop = false, producer: Promise<void> | undefined;
  let fault = false;
  const metrics: Record<string, any> = { root, historicalSnapshotUsed: !!historical, seedEvents: seedCount, liveBatchSize,chunkRows,
    sourceEvents: 0, deltaFrames: 0, chunks: 0, bytes: 0, sourceWriteMs: [], reportMs: [], lag: [], failures: [] };
  const midnight = Date.UTC(2026, 9, 29), site = 'migration-probe-' + randomUUID();
  let sequence = 1_000_000;
  const makeEvent = (at: number, visitor: string, pathname: string): Receipt => ({
    id: randomUUID(), teamId: team, siteId: site, sequence: String(sequence++), receivedAt: at,
    visitorId: visitor, previousVisitorId: visitor, name: 'pageview', hostname: 'migration.evumi.test', pathname,
    props: { scenario: 'native-migration' }, interactive: true, referrer: '', source: '',
    utmSource: 'MiXeD 中文 & ?=+', utmMedium: '', utmCampaign: '', utmContent: '', utmTerm: '',
    browser: 'Chrome', os: 'Linux', device: 'Desktop', country: '', trackerVersion: 1,
    scrollDepth: null, engagementTime: 0, revenue: null,
  });
  const batch = (events: Receipt[]): IngestBatch => ({ id: randomUUID(), teamId: team, events });
  const q: ReportRequest = { teamId: team, siteId: site, start: midnight - 3 * 86400000, end: midnight + 86400000, timezone: 'UTC' };
  const samples = (a: number[]) => { const sorted = [...a].sort((x,y)=>x-y); return { n:a.length,p50:sorted[Math.floor(a.length*.5)]||0,p95:sorted[Math.floor(a.length*.95)]||0,max:sorted.at(-1)||0 }; };
  try {
    const seedStart = performance.now(); let lastLog = seedStart;
    for (let n = 0; n < seedCount; n += 128) {
      const events = Array.from({ length: Math.min(128, seedCount-n) }, (_,i) => makeEvent(midnight-86400000+(n+i)*100 % 80000000,'seed-'+((n+i)%512),'/history/'+((n+i)%8)));
      await source.ingest(batch(events));
      if (performance.now()-lastLog>5000) { log('seeding', { events:n+events.length,total:seedCount }); lastLog=performance.now(); }
    }
    await source.ingest(batch([makeEvent(midnight-5000,'cross-day','/before-midnight')]));
    metrics.seedSeconds=(performance.now()-seedStart)/1000;
    const db = await internal(source).serial(() => internal(source).catalog(team));
    const dest = await internal(target).serial(() => internal(target).catalog(team));
    capture = new Capture(source, db); await capture.install();
    const snap = await snapshot(source, db); reader = snap.c;
    const sourceID = randomUUID();
    receiver = new Receiver(target, dest, join(root,'receiver.sqlite'), sourceID, snap.cursor);
    await receiver.initialize();
    // Destination is a new, private installation. Reject pre-existing business data.
    for (const table of snap.schema) {
      const o=internal(target);
      const present=await o.serial(()=>rows(o.connection,'SELECT table_name FROM duckdb_tables() WHERE database_name=? AND table_name=?',[dest,table.name]));
      // Older copies may contain retained repair audit tables not created in an empty database.
      if(!present.length)await o.serial(()=>o.connection.run(`CREATE TABLE ${dest}.${quote(table.name)} ${table.ddl.slice(table.ddl.indexOf('('))}`));
      const count=Number((await o.serial(()=>rows(o.connection,`SELECT count(*) n FROM ${dest}.${quote(table.name)}`)))[0].n);
      if (table.name === 'schema_migrations') {
        assert.deepEqual(await fingerprints(target,dest,[table]),await fingerprints(source,db,[table]),'Schema migrations must match');
        continue;
      }
      assert.equal(count,0,'Destination is not empty');
      await o.serial(()=>o.connection.run(`DELETE FROM ${dest}.${quote(table.name)}`));
    }
    const baseBefore=metrics.sourceEvents;
    const sourceBaseline=await source.overview(q);
    const streamStarted=performance.now();
    producer=(async()=>{
      let i=0;
      while(!stop){
        const events=Array.from({length:liveBatchSize},(_,j)=>makeEvent((i+j)%5===0?midnight-3000-(i+j):midnight+1000+(i+j)*100,
          (i+j)%7===0?'cross-day':'live-'+((i+j)%256),'/live/'+((i+j)%5)));
        const start=performance.now(); await capture!.ingest(batch(events)); metrics.sourceWriteMs.push(performance.now()-start);
        metrics.sourceEvents+=events.length;i+=events.length;
        if(i%(liveBatchSize*4)===0){const t=performance.now();await source.overview(q);metrics.reportMs.push(performance.now()-t);}
        await sleep(25);
      }
    })().catch(e=>{fault=true;metrics.failures.push('source:'+String(e));});
    log('baseline_started',{tables:snap.schema.length,seedEvents:seedCount});
    const exported = new Map<string,number>(); let corrupted=false, duplicate=false;
    const plans=snap.schema.flatMap(table=>table.name==='events'?[{table,phase:'history'},{table,phase:'today'}]:[{table,phase:'all'}]);
    plans.sort((a,b)=>(a.phase==='history'?-1:a.phase==='today'?1:0)-(b.phase==='history'?-1:b.phase==='today'?1:0));
    for(const {table,phase} of plans){
      if(table.name==='schema_migrations'){exported.set(table.name,table.count);continue;}
      log('table_started',{table:table.name,phase,rows:table.count});
      let after=-1;
      const condition=phase==='history'?` AND received_at < ${midnight}`:phase==='today'?` AND received_at >= ${midnight}`:'';
      while(true){
        assert(performance.now()-streamStarted<120000,'Baseline exceeded 120s resource budget');
        const o=internal(source);
        const ids=await o.serial(()=>rows(snap.c,`SELECT rowid r FROM ${db}.${quote(table.name)} WHERE rowid>?${condition} ORDER BY rowid LIMIT ${chunkRows}`,[after]));
        if(!ids.length)break;
        const last=Number(ids.at(-1)!.r);assert(Number.isSafeInteger(last)&&last>after);
        const file=join(spool,randomUUID()+'.parquet');
        await o.serial(()=>snap.c.run(`COPY (SELECT ${table.columns.map(quote).join(',')} FROM ${db}.${quote(table.name)} WHERE rowid>${after} AND rowid<=${last}${condition} ORDER BY rowid) TO ${literal(file)} (FORMAT PARQUET)`));
        const bytes=readFileSync(file),checksum=sha(bytes),id=table.name+':'+phase+':'+after+':'+last;
        const importChunk=async(data:Buffer,failAfterData=false)=>{
          assert.equal(sha(data),checksum,'Chunk checksum mismatch');
          const targetFile=join(spool,'incoming-'+randomUUID()+'.parquet');writeFileSync(targetFile,data,{mode:0o600});
          const t=internal(target);
          try {
          await t.serial(async()=>{
            const existing=await rows(t.connection,`SELECT hash FROM ${dest}.rehearsal_chunks WHERE id=?`,[id]);
            if(existing.length){assert.equal(existing[0].hash,checksum);return;}
            await t.connection.run('BEGIN');
            try{await t.connection.run(`INSERT INTO ${dest}.${quote(table.name)} BY NAME SELECT * FROM read_parquet(${literal(targetFile)})`);
              await t.connection.run(`INSERT INTO ${dest}.rehearsal_chunks VALUES (?,?)`,[id,checksum]);await t.connection.run('COMMIT');}
            catch(e){await t.connection.run('ROLLBACK');throw e;}
          });
          if(failAfterData)throw new Error('Injected chunk acknowledgement loss');
          } finally {rmSync(targetFile);}
        };
        if(!corrupted){await assert.rejects(importChunk(bytes.subarray(0,Math.max(1,bytes.length-17))),/checksum/);corrupted=true;await sleep(100);}
        if(!duplicate){
          log('baseline_restart_injection');
          await assert.rejects(importChunk(bytes,true),/Injected/);
          receiver.close();await target.close();target=await isolated(targetDir);
          await internal(target).serial(()=>internal(target).catalog(team));
          receiver=new Receiver(target,dest,join(root,'receiver.sqlite'),sourceID,snap.cursor);await receiver.initialize();
          metrics.baselineReceiverRestartResumed=true;
          log('baseline_restart_resumed');
        }
        await importChunk(bytes);
        if(!duplicate){await importChunk(bytes);duplicate=true;}
        exported.set(table.name,(exported.get(table.name)||0)+ids.length);metrics.chunks++;metrics.bytes+=bytes.length;after=last;rmSync(file);
        if(metrics.chunks%10===0)log('baseline_progress',{chunks:metrics.chunks,bytes:metrics.bytes,seconds:(performance.now()-streamStarted)/1000});
        await sleep(10);
      }
    }
    for(const table of snap.schema)assert.equal(exported.get(table.name)||0,table.count,'Snapshot row count');
    sameReport(await target.overview(q),sourceBaseline,'Baseline snapshot must exclude writes committed during export');
    await internal(source).serial(()=>snap.c.run('ROLLBACK'));snap.c.closeSync();reader=undefined;
    metrics.baselineSeconds=(performance.now()-streamStarted)/1000;metrics.writesDuringBaseline=metrics.sourceEvents-baseBefore;
    assert(metrics.writesDuringBaseline>0);metrics.snapshotChunksResent=true;metrics.corruptedChunkRejected=true;
    log('baseline_complete',{seconds:metrics.baselineSeconds,bytes:metrics.bytes,writesDuringBaseline:metrics.writesDuringBaseline});
    metrics.baselineRows=Object.fromEntries(snap.schema.map(t=>[t.name,t.count]));
    metrics.initialBacklogFrames=await capture.tail()-receiver.cursor();
    const eventsBeforeCatchup=metrics.sourceEvents;
    // Receive while source continues writing, and deliberately lose an acknowledgement.
    let crashTested=false, gapTested=false, replayTested=false;
    const pump=async()=>{
      const frames=await capture!.read(receiver!.cursor());
      if(!frames.length){await sleep(10);return;}
      if(!gapTested&&frames.length>1){await assert.rejects(receiver!.apply(frames[1]!),/gap/);gapTested=true;}
      for(const frame of frames){
        if(!crashTested){
          const before=receiver!.cursor();await assert.rejects(receiver!.apply(frame,true),/Injected/);assert.equal(receiver!.cursor(),before);
          receiver!.close();await target.close();target=await isolated(targetDir);
          await internal(target).serial(()=>internal(target).catalog(team));
          receiver=new Receiver(target,dest,join(root,'receiver.sqlite'),sourceID,snap.cursor);
          await receiver.initialize();
          const changed=frame.payload+' ';await assert.rejects(receiver.apply({...frame,payload:changed,hash:sha(changed)}),/content changed/);
          crashTested=true;
        }
        await receiver!.apply(frame);metrics.deltaFrames++;
        if(!replayTested){await receiver!.apply(frame);replayTested=true;}
      }
      const lag=await capture!.tail()-receiver!.cursor();
      metrics.lag.push({seconds:(performance.now()-streamStarted)/1000,frames:lag});
      if(lag===0&&metrics.firstCaughtUpSeconds===undefined)metrics.firstCaughtUpSeconds=(performance.now()-streamStarted)/1000;
    };
    const catchStart=performance.now();let boundedSince: number|undefined;
    // An active producer may always be one batch ahead. Require a bounded tail
    // for ten seconds, then reconcile every final committed cursor and table.
    while(!fault){
      assert(performance.now()-catchStart<120000,'Live catch-up exceeded 120s');
      await pump();
      const lag=await capture.tail()-receiver.cursor();
      boundedSince=lag<=1?(boundedSince??performance.now()):undefined;
      if(boundedSince!==undefined&&performance.now()-boundedSince>=10000)break;
    }
    metrics.boundedLagWhileSourceWriting=!fault;
    stop=true;await producer;producer=undefined;
    metrics.liveCatchupSeconds=(performance.now()-catchStart)/1000;
    metrics.liveIncomingEvents=metrics.sourceEvents-eventsBeforeCatchup;
    metrics.liveIncomingEventsPerSecond=metrics.liveIncomingEvents/metrics.liveCatchupSeconds;
    const barrier=await capture.tail();metrics.finalTailFrames=barrier-receiver.cursor();
    const finalStart=performance.now();
    while(receiver.cursor()<barrier&&!fault){assert(performance.now()-finalStart<60000,'Final tail exceeded 60s');await pump();}
    metrics.finalTailMs=performance.now()-finalStart;metrics.finalCursor=barrier;
    // Resume from durable source journal and receiver cursor after both owners restart.
    await source.close();source=await isolated(sourceDir);await internal(source).serial(()=>internal(source).catalog(team));
    capture=new Capture(source,db);await capture.install();
    const beforeRollback=await capture.tail();capture.failCommit=true;
    await assert.rejects(capture.ingest(batch([makeEvent(midnight,'rollback','/must-not-exist')])),/Injected source/);
    assert.equal(await capture.tail(),beforeRollback);metrics.sourceRollbackNotReplicated=true;
    await capture.ingest(batch([makeEvent(midnight-1000,'cross-day','/late-after-restart'),makeEvent(midnight+60000,'cross-day','/after-restart')]));
    metrics.sourceEvents+=2;
    const restartStart=performance.now();
    while(receiver.cursor()<await capture.tail()){assert(performance.now()-restartStart<60000,'Restart tail exceeded 60s');await pump();}
    assert.deepEqual(await fingerprints(target,dest,snap.schema),await fingerprints(source,db,snap.schema),'Native table fingerprint mismatch');
    sameReport(await target.overview(q),await source.overview(q),'Final report mismatch');
    const sum=await source.overview(q);assert.equal(sum.events,seedCount+1+metrics.sourceEvents);
    metrics.persistedEvents=sum.events;metrics.sourceRestartResumed=true;metrics.receiverRestartResumed=crashTested;
    metrics.cursorGapRejected=gapTested;metrics.duplicateDeltaIgnored=replayTested;metrics.cursorTamperRejected=crashTested;
    metrics.nativeTablesMatched=snap.schema.length;metrics.baselineCursor=snap.cursor;metrics.lateAndCrossDayRowsMatched=true;
    metrics.writeLatency=samples(metrics.sourceWriteMs);metrics.reportLatency=samples(metrics.reportMs);
    delete metrics.sourceWriteMs;delete metrics.reportMs;
    assert(!fault&&metrics.failures.length===0);metrics.success=true;
    writeFileSync(join(root,'result.json'),JSON.stringify(metrics,null,2),{mode:0o600});log('result',metrics);
    return metrics;
  } catch(e){stop=true;metrics.success=false;metrics.failure=String(e);writeFileSync(join(root,'result.json'),JSON.stringify(metrics,null,2),{mode:0o600});log('failed',{root,error:String(e)});throw e;}
  finally{
    stop=true;await producer;
    if(reader){try{await reader.run('ROLLBACK');}finally{reader.closeSync();}}
    receiver?.close();await source.close();await target.close();
  }
}
/** Finalize a stopped fixture after a gate failure; preserve the original failure record. */
export async function finalizeStoppedRehearsal(root: string) {
  assert.equal(process.env.EVUMI_MIGRATION_REHEARSAL,'1');
  const previous=JSON.parse(readFileSync(join(root,'result.json'),'utf8'));
  assert.equal(previous.success,false,'Only a failed, stopped fixture may be finalized');
  assert.match(previous.failure,/Live catch-up exceeded/);
  const historical=process.env.EVUMI_REHEARSAL_SNAPSHOT;assert(historical);
  const control=new Database(join(historical,'control.sqlite'),{readonly:true});
  const team=(control.query('SELECT team_id FROM sites ORDER BY id LIMIT 1').get() as any).team_id;control.close();
  const source=await isolated(join(root,'source')),target=await isolated(join(root,'target'));
  let receiver:Receiver|undefined,reader:DuckDBConnection|undefined;
  try{
    const o=internal(source),db=await o.serial(()=>o.catalog(team));
    const dest=await internal(target).serial(()=>internal(target).catalog(team));
    const meta=new Database(join(root,'receiver.sqlite'),{readonly:true});
    const states=meta.query('SELECT source,cursor FROM state').all() as any[];meta.close();assert.equal(states.length,1);
    receiver=new Receiver(target,dest,join(root,'receiver.sqlite'),states[0].source,previous.baselineCursor);await receiver.initialize();
    const capture=new Capture(source,db),barrier=await capture.tail(),remaining=barrier-receiver.cursor();
    const start=performance.now();
    while(receiver.cursor()<barrier){
      assert(performance.now()-start<60000);
      const frames=await capture.read(receiver.cursor());assert(frames.length);
      for(const frame of frames)await receiver.apply(frame);
    }
    const tailMs=performance.now()-start,snap=await snapshot(source,db);reader=snap.c;
    assert.deepEqual(await fingerprints(target,dest,snap.schema),await fingerprints(source,db,snap.schema));
    const sites=await o.serial(()=>rows(o.connection,`SELECT DISTINCT site_id FROM ${db}.events WHERE starts_with(site_id,'migration-probe-')`));assert.equal(sites.length,1);
    const midnight=Date.UTC(2026,9,29),q:ReportRequest={teamId:team,siteId:sites[0].site_id,start:midnight-3*86400000,end:midnight+86400000,timezone:'UTC'};
    const sourceReport=await source.overview(q);sameReport(await target.overview(q),sourceReport);
    const frames=await capture.read(0,100000);assert.equal(frames.length,barrier);
    const written=frames.reduce((n,f)=>n+Number((decode(f.payload).mutations as Mutation[]).find(m=>m.sql.startsWith('INSERT INTO __SOURCE__.ingest_batches VALUES'))!.values[2]),0);
    assert.equal(sourceReport.events,previous.seedEvents+1+written);
    const bounded=previous.lag.slice(previous.lag.findLastIndex((x:any)=>x.frames>1)+1);
    assert(bounded.length>=2&&bounded.at(-1).seconds-bounded[0].seconds>=10);
    const result={success:true,initialGateFailure:previous.failure,sourceWasStoppedBeforeResume:true,
      baselineSeconds:previous.baselineSeconds,baselineRows:previous.baselineRows,initialBacklogFrames:previous.initialBacklogFrames,
      boundedFrames:1,boundedObservationSeconds:bounded.at(-1).seconds-bounded[0].seconds,
      remainingFrames:remaining,finalTailMs:tailMs,finalCursor:barrier,syntheticEvents:sourceReport.events,
      deltaEvents:written,nativeTablesMatched:snap.schema.length,sourceUnchangedDuringFinalization:await capture.tail()===barrier};
    assert(result.sourceUnchangedDuringFinalization);
    writeFileSync(join(root,'finalized-result.json'),JSON.stringify(result,null,2),{mode:0o600});log('finalized',result);return result;
  }finally{if(reader){await reader.run('ROLLBACK');reader.closeSync();}receiver?.close();await source.close();await target.close();}
}
if(import.meta.main){
  if(process.env.EVUMI_REHEARSAL_RESUME)await finalizeStoppedRehearsal(process.env.EVUMI_REHEARSAL_RESUME);
  else await rehearse();
}
