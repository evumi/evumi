import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import type { Receipt } from '@evumi/shared';
import { AnalyticsStore } from './index';
import type { StorageOptions } from './storage';
import { migrationHash, type MigrationOptions, type NativeManifest, type NativeChunk, type NativeFrame } from './native-migration';

const extensionDirectory=process.env.EVUMI_OBJFS_EXTENSIONS;
const roots:string[]=[],opened=new Set<AnalyticsStore>();
afterEach(async()=>{for(const s of opened)await s.close();opened.clear();for(const d of roots.splice(0))rmSync(d,{recursive:true,force:true});});
const teamId='migration-team',migrationId='migration-001',cutoff=Date.UTC(2026,9,30);
const event=(extra:Partial<Receipt>={}):Receipt=>({id:randomUUID(),teamId,siteId:'site-a',sequence:'9007199254740993',receivedAt:cutoff-60000,
 visitorId:'visitor',previousVisitorId:'visitor',name:'pageview',hostname:'example.test',pathname:'/old',props:{unicode:'中文',value:'001.230'},interactive:true,
 referrer:'',source:'Old Source',utmSource:'source',utmMedium:'',utmCampaign:'',utmContent:'',utmTerm:'',browser:'Firefox',os:'Linux',device:'Desktop',country:'',
 trackerVersion:1,scrollDepth:null,engagementTime:0,revenue:{amount:'1.234',currency:'USD'},...extra});
async function open(mode:'source'|'receiver',dir?:string,options:Partial<MigrationOptions>={},storage?:StorageOptions){
 if(!dir){dir=mkdtempSync(join(tmpdir(),'evumi-migration-test-'));roots.push(dir);}
 const s=await AnalyticsStore.open(dir,{memoryLimit:'128MB',maxAttached:4,migration:{mode,minFreeBytes:0,log:()=>{},...options},...storage&&{storage,extensionDirectory}});opened.add(s);return {s,dir};
}
async function close(s:AnalyticsStore){await s.close();opened.delete(s);}
const command=(s:AnalyticsStore,action:string,more:Record<string,unknown>={}):Promise<any>=>s.migration({teamId,migrationId,action,...more});
const ingest=(s:AnalyticsStore,events:Receipt[],id:string=randomUUID())=>s.ingest({id,teamId,events});
async function begin(s:AnalyticsStore,t:AnalyticsStore){const m=await command(s,'start',{cutoff}) as NativeManifest;await command(t,'receive-start',{manifest:m});return m;}
async function transfer(s:AnalyticsStore,t:AnalyticsStore,m:NativeManifest,limit=2048){
 const status=await command(t,'status');
 for(let plan=0;plan<m.plans.length;plan++){
  let offset=status.offsets[plan] as number;
  while(offset<m.plans[plan]!.count){const chunk=await command(s,'chunk',{plan,offset,limit}) as NativeChunk;const result=await command(t,'receive-chunk',{chunk});offset=result.offset;}
 }
 const sealed=await command(t,'receive-seal');await command(s,'seal',sealed);
}
async function drain(s:AnalyticsStore,t:AnalyticsStore){
 for(;;){const status=await command(t,'status');const {frames,tail}=await command(s,'read',{after:status.cursor});
  for(const frame of frames as NativeFrame[]){await command(t,'apply',{frame});await command(s,'ack',{cursor:frame.cursor,hash:frame.hash});}
  if((await command(t,'status')).cursor===tail)return;
 }
}
async function equalData(s:AnalyticsStore,t:AnalyticsStore){expect(await command(t,'fingerprints')).toEqual(await command(s,'fingerprints'));}

test('owner snapshot and typed journal preserve late-session merges, attribution, decimals, bots, dedup and restart recovery',async()=>{
 let {s,dir:sourceDir}=await open('source'),{s:t,dir:targetDir}=await open('receiver');
 const a=event({receivedAt:cutoff-20*60000}),b=event({receivedAt:cutoff+20*60000,pathname:'/second'});
 await ingest(s,[a,b]);
 await s.ingestBots({id:'old-bot',teamId,events:[{id:'expired-bot',teamId,siteId:'site-a',receivedAt:Date.now()-29*86400000,name:'pageview',hostname:'example.test',pathname:'/',bot:'crawler',category:'crawler',detector:'both'}]});
 const m=await begin(s,t);
 await expect(ingest(t,[event()])).rejects.toThrow('does not accept ingestion');
 await expect(s.publishImport(teamId,'site-a','anything')).rejects.toThrow('fenced');
 // Bridging and earlier arrivals modify existing history, not only the newest date partition.
 const bridge=event({receivedAt:cutoff,pathname:'/bridge'});
 await ingest(s,[bridge],'bridge-batch');
 await ingest(s,[event({receivedAt:cutoff-25*60000,source:'New earliest source',country:'JP'})]);
 await s.ingestBots({id:'new-bots',teamId,events:[{id:'fresh-bot',teamId,siteId:'site-a',receivedAt:Date.now(),name:'pageview',hostname:'example.test',pathname:'/bot',bot:'test',category:'crawler',detector:'isbot'}]});
 const {cursor:before}=await command(s,'status');
 await expect(ingest(s,[event({hostname:null as unknown as string})])).rejects.toThrow();
 expect((await command(s,'status')).cursor).toBe(before);
 // Replay source batch must not create another journal frame.
 expect(await ingest(s,[bridge],'bridge-batch')).toMatchObject({duplicate:true});
 expect((await command(s,'status')).cursor).toBe(before);
 const plan=m.plans.findIndex(p=>p.table==='events'&&p.partition==='history');
 const chunk=await command(s,'chunk',{plan,offset:0,limit:1}) as NativeChunk;
 await expect(command(t,'receive-chunk',{chunk:{...chunk,hash:'bad'}})).rejects.toThrow('checksum');
 await command(t,'receive-chunk',{chunk});await close(t);({s:t}=await open('receiver',targetDir));
 expect(await command(t,'receive-chunk',{chunk})).toMatchObject({duplicate:true});
 const altered={...chunk,rows:chunk.rows.map(r=>r.map(v=>v==='example.test'?'changed.test':v))};
 const {hash:_,...body}=altered;
 await expect(command(t,'receive-chunk',{chunk:{...body,hash:migrationHash(body)}})).rejects.toThrow('content changed');
 await transfer(s,t,m,1);
 // Completed baseline survives owner restart and continues the same durable journal.
 await close(s);({s}=await open('source',sourceDir));
 await ingest(s,[event({visitorId:'new',previousVisitorId:'new',pathname:'/after-restart',receivedAt:cutoff+5000})]);
 const {frames}=await command(s,'read',{after:0});
 await expect(command(t,'apply',{frame:frames[1]})).rejects.toThrow('gap');
 await command(t,'apply',{frame:frames[0]});await close(t);({s:t}=await open('receiver',targetDir));
 expect(await command(t,'apply',{frame:frames[0]})).toMatchObject({duplicate:true});
 const changed=JSON.stringify([{kind:'batch',id:'other',at:Date.now(),written:0}]);
 await expect(command(t,'apply',{frame:{...frames[0],payload:changed,hash:createHash('sha256').update(changed).digest('hex')}})).rejects.toThrow('content changed');
 await command(s,'ack',{cursor:frames[0].cursor,hash:frames[0].hash});
 await drain(s,t);await equalData(s,t);
 expect((await command(s,'status')).journalBytes).toBe(0);
 const report={teamId,siteId:'site-a',start:cutoff-86400000,end:cutoff+86400000,timezone:'UTC'};
 expect(await t.overview(report)).toEqual(await s.overview(report));
},30000);

test('source restart invalidates incomplete MVCC baseline instead of silently mixing snapshots',async()=>{
 let {s,dir}=await open('source');const {s:t}=await open('receiver');await ingest(s,[event()]);await begin(s,t);await close(s);({s}=await open('source',dir));
 expect((await command(s,'status')).phase).toBe('invalid');
 await expect(command(s,'chunk',{plan:0,offset:0})).rejects.toThrow('restarted');
 await expect(command(s,'read',{after:0})).rejects.toThrow('restarted');
 expect(await ingest(s,[event({visitorId:'after',previousVisitorId:'after'})])).toMatchObject({written:1});
},10000);

test('capacity exhaustion invalidates migration atomically while normal ingestion remains available',async()=>{
 const {s}=await open('source',undefined,{maxJournalBytes:1024}),{s:t}=await open('receiver');await ingest(s,[event()]);await begin(s,t);
 expect(await ingest(s,[event({props:{large:'x'.repeat(2048)}})])).toMatchObject({written:1});
 expect((await command(s,'status')).phase).toBe('invalid');
 await expect(command(s,'read',{after:0})).rejects.toThrow('capacity');
 expect(await ingest(s,[event()])).toMatchObject({written:1});
},10000);

test('receiver rejects nonempty data, foreign identity, unsafe schemas and SQL-shaped deltas',async()=>{
 const {s}=await open('source'),{s:t}=await open('receiver');await ingest(s,[event()]);const m=await command(s,'start',{cutoff}) as NativeManifest;
 await expect(command(t,'receive-start',{manifest:{...m,teamId:'other'}})).rejects.toThrow('manifest');
 const evil=structuredClone(m);evil.tables[0]!.columns[0]!.type='VARCHAR); DROP TABLE events;--';
 await expect(command(t,'receive-start',{manifest:evil})).rejects.toThrow('schema mismatch');
 await command(t,'receive-start',{manifest:m});await transfer(s,t,m);
 const payload=JSON.stringify([{kind:'sql',sql:'DELETE FROM events'}]);
 await expect(command(t,'apply',{frame:{migrationId,teamId,cursor:1,payload,hash:createHash('sha256').update(payload).digest('hex')}})).rejects.toThrow('Invalid native');
 expect((await command(t,'status')).cursor).toBe(0);
 await close(t);const root=roots.at(-1)!;
 const ordinary=await AnalyticsStore.open(root);opened.add(ordinary);await ingest(ordinary,[event()]);await close(ordinary);
 const {s:t2}=await open('receiver',root);
 await expect(command(t2,'receive-start',{migrationId:'different',manifest:{...m,migrationId:'different'}})).rejects.toThrow('another baseline');
},10000);

test('baseline expiration releases pinned snapshot and reports failure',async()=>{
 const {s}=await open('source',undefined,{snapshotMaxMs:100}),{s:t}=await open('receiver');await ingest(s,[event()]);await begin(s,t);
 await Bun.sleep(180);expect((await command(s,'status')).phase).toBe('invalid');expect(await ingest(s,[event()])).toMatchObject({written:1});
},10000);


test('a baseline that keeps progressing outlives the idle window, and a stalled one expires',async()=>{
 const lines:string[]=[];
 const {s}=await open('source',undefined,{snapshotIdleMs:400,log:line=>lines.push(line)}),{s:t}=await open('receiver');
 await ingest(s,Array.from({length:6},(_,n)=>event({visitorId:'v'+n,previousVisitorId:'v'+n})));
 const m=await begin(s,t),started=Date.now();
 // One row per chunk with a pause: the whole copy takes several idle windows but never stalls for one.
 const status=await command(t,'status');let stoppedAt:{plan:number;offset:number}|undefined;
 for(let plan=0;plan<m.plans.length&&!stoppedAt;plan++){
  let offset=status.offsets[plan] as number;
  while(offset<m.plans[plan]!.count){
   if(Date.now()-started>1300){stoppedAt={plan,offset};break;}
   const chunk=await command(s,'chunk',{plan,offset,limit:1}) as NativeChunk;offset=(await command(t,'receive-chunk',{chunk})).offset;await Bun.sleep(150);
  }
 }
 expect(stoppedAt).toBeDefined();expect(Date.now()-started).toBeGreaterThan(1200);
 const live=await command(s,'status');
 expect(live.phase).toBe('baseline');expect(live.baseline).toMatchObject({plan:expect.any(Number),chunks:expect.any(Number)});
 expect(live.baseline.idleRemainingMs).toBeLessThanOrEqual(400);
 // Asking for the same position again proves nothing was accepted, so it does not renew the snapshot.
 for(let n=0;n<5;n++){await Bun.sleep(120);await command(s,'chunk',{...stoppedAt!,limit:1}).catch(()=>{});}
 const stalled=await command(s,'status');
 expect(stalled.phase).toBe('invalid');expect(stalled.reason).toContain('no baseline progress');expect(stalled.baseline).toBeUndefined();
 await expect(command(s,'chunk',{...stoppedAt!,limit:1})).rejects.toThrow('no baseline progress');
 expect(await ingest(s,[event()])).toMatchObject({written:1});
 expect(lines.some(line=>line.includes('baseline started')&&line.includes('idleWindowMs=400'))).toBe(true);
 expect(lines.some(line=>line.includes('baseline expired')&&/chunks=\d+ rows=\d+/.test(line))).toBe(true);
 expect(lines.join('\n')).not.toContain('example.test');
},15000);

test('the absolute snapshot lifetime ends a baseline even while it progresses',async()=>{
 const {s}=await open('source',undefined,{snapshotIdleMs:300,snapshotMaxMs:500}),{s:t}=await open('receiver');
 await ingest(s,Array.from({length:6},(_,n)=>event({visitorId:'v'+n,previousVisitorId:'v'+n})));
 const m=await begin(s,t),plan=m.plans.findIndex(p=>p.table==='events'&&p.partition==='history');
 for(let offset=0;offset<6;offset++){
  const chunk=await command(s,'chunk',{plan,offset,limit:1}).catch(()=>undefined) as NativeChunk|undefined;if(!chunk)break;
  await command(t,'receive-chunk',{chunk});await Bun.sleep(130);
 }
 const ended=await command(s,'status');
 expect(ended.phase).toBe('invalid');expect(ended.reason).toContain('absolute snapshot lifetime');
 await expect(command(s,'seal',{manifestHash:migrationHash(m)})).rejects.toThrow('absolute snapshot lifetime');
},10000);

test('snapshot limits come from the environment and reject malformed values',async()=>{
 const {migrationLimitsFromEnv}=await import('./native-migration');
 expect(migrationLimitsFromEnv({})).toEqual({});
 expect(migrationLimitsFromEnv({EVUMI_MIGRATION_SNAPSHOT_IDLE_MS:'900000',EVUMI_MIGRATION_SNAPSHOT_MAX_MS:'7200000'})).toEqual({snapshotIdleMs:900000,snapshotMaxMs:7200000});
 expect(()=>migrationLimitsFromEnv({EVUMI_MIGRATION_SNAPSHOT_IDLE_MS:'10m'})).toThrow('whole number of milliseconds');
 // Out of range fails here, at startup, not later inside the store.
 for(const env of [{EVUMI_MIGRATION_SNAPSHOT_IDLE_MS:'50'},{EVUMI_MIGRATION_SNAPSHOT_IDLE_MS:'0'},{EVUMI_MIGRATION_SNAPSHOT_IDLE_MS:'90000000'},{EVUMI_MIGRATION_SNAPSHOT_MAX_MS:'700000000'}])
  expect(()=>migrationLimitsFromEnv(env)).toThrow('must be between 100 and');
 await expect(open('source',undefined,{snapshotIdleMs:50})).rejects.toThrow('Invalid migration capacity limit');
 await expect(open('source',undefined,{snapshotMaxMs:8*86400000})).rejects.toThrow('Invalid migration capacity limit');
});

test('seeked chunks carry exactly the rows of their offsets across retries, resumes, limits and deleted rows',async()=>{
 const {s}=await open('source'),{s:t}=await open('receiver');
 // Sessions merge and are deleted during ingestion, which leaves gaps in rowid order.
 for(let batch=0;batch<4;batch++)await ingest(s,Array.from({length:60},(_,n)=>event({visitorId:'v'+(n%23),previousVisitorId:'v'+((n+batch)%23),receivedAt:cutoff-3600000+batch*600000+n*7000,pathname:'/p'+n})));
 const m=await begin(s,t);
 for(let plan=0;plan<m.plans.length;plan++){
  const total=m.plans[plan]!.count;if(!total||m.plans[plan]!.table==='schema_migrations')continue;
  // One request for everything reads from offset zero and never seeks: the reference order.
  const whole=await command(s,'chunk',{plan,offset:0,limit:8192}) as NativeChunk;expect(whole.rows.length).toBe(total);
  const walked:(string|null)[][]=[];let offset=0;
  while(offset<total){
   const chunk=await command(s,'chunk',{plan,offset,limit:7}) as NativeChunk;
   expect(chunk.rows).toEqual(whole.rows.slice(offset,offset+7));
   // The retry of a lost response is byte-identical.
   expect(await command(s,'chunk',{plan,offset,limit:7})).toEqual(chunk);
   const {hash,...body}=chunk;expect(hash).toBe(migrationHash(body));
   walked.push(...chunk.rows);offset+=chunk.rows.length;
  }
  expect(walked).toEqual(whole.rows);
  // A resumed relay starts in the middle with no remembered position, then continues with another chunk size.
  const middle=Math.floor(total/2);
  const resumed=await command(s,'chunk',{plan,offset:middle,limit:5}) as NativeChunk;expect(resumed.rows).toEqual(whole.rows.slice(middle,middle+5));
  if(middle+resumed.rows.length<total)expect((await command(s,'chunk',{plan,offset:middle+resumed.rows.length,limit:11}) as NativeChunk).rows).toEqual(whole.rows.slice(middle+resumed.rows.length,middle+resumed.rows.length+11));
 }
 await transfer(s,t,m,13);await equalData(s,t);
},30000);

test('baseline validates native values independently of transport checksums',async()=>{
 const {s}=await open('source'),{s:t}=await open('receiver');await ingest(s,[event()]);
 const m=await begin(s,t),plan=m.plans.findIndex(p=>p.table==='events'&&p.partition==='history');
 const chunk=await command(s,'chunk',{plan,offset:0});
 const {hash,...body}=chunk;body.rows=body.rows.map((row:any[])=>row.map(v=>v==='example.test'?'changed.test':v));
 await command(t,'receive-chunk',{chunk:{...body,hash:migrationHash(body)}});
 await expect(transfer(s,t,m)).rejects.toThrow('fingerprint mismatch');
 expect((await command(t,'status')).phase).toBe('baseline');
},10000);

test('receiver rolls back a partially applied frame and its cursor together',async()=>{
 const {s}=await open('source'),{s:t}=await open('receiver');await ingest(s,[event()]);
 const m=await begin(s,t);await transfer(s,t,m);
 await ingest(s,[event({visitorId:'next',previousVisitorId:'next'})]);
 const {frames}=await command(s,'read',{after:0}),frame=frames[0];
 const mutations=JSON.parse(frame.payload),batch=mutations.find((v:any)=>v.kind==='batch');
 const inserted=mutations.find((v:any)=>v.kind==='events');inserted.rows[0].hostname=null;
 const payload=JSON.stringify([batch,inserted]);
 await expect(command(t,'apply',{frame:{...frame,payload,hash:createHash('sha256').update(payload).digest('hex')}})).rejects.toThrow();
 expect((await command(t,'status')).cursor).toBe(0);
 await command(t,'apply',{frame});await command(s,'ack',{cursor:frame.cursor,hash:frame.hash});
 await equalData(s,t);
},10000);


test('delta groups roll back every frame together and preserve replay identity',async()=>{
 const {s}=await open('source'),{s:t}=await open('receiver');await ingest(s,[event()]);
 const m=await begin(s,t);await transfer(s,t,m);const before=await command(t,'fingerprints');
 await ingest(s,[event({visitorId:'one',previousVisitorId:'one'})]);
 await ingest(s,[event({visitorId:'two',previousVisitorId:'two'})]);
 const {frames}=await command(s,'read',{after:0});const broken=structuredClone(frames);
 const mutations=JSON.parse(broken[1].payload);mutations.find((v:any)=>v.kind==='events').rows[0].hostname=null;
 broken[1].payload=JSON.stringify(mutations);broken[1].hash=createHash('sha256').update(broken[1].payload).digest('hex');
 await expect(command(t,'apply-many',{frames:broken})).rejects.toThrow();
 expect(await command(t,'fingerprints')).toEqual(before);
 await expect(command(t,'apply-many',{frames:Array(33).fill(frames[0])})).rejects.toThrow('Invalid delta group');
 expect(await command(t,'apply-many',{frames})).toMatchObject({cursor:2,applied:2});
 expect(await command(t,'apply-many',{frames})).toMatchObject({cursor:2,applied:0});
 await equalData(s,t);
},10000);


test('receiver finalization is explicit and allows the restored installation to become a future source',async()=>{
 const {s}=await open('source');let {s:t,dir}=await open('receiver');await ingest(s,[event()]);
 const m=await begin(s,t);
 await expect(command(t,'end',{cursor:0})).rejects.toThrow('complete baseline');
 await transfer(s,t,m);await ingest(s,[event()]);await drain(s,t);
 await expect(command(t,'end',{cursor:0})).rejects.toThrow('exact durable cursor');
 await command(t,'end',{cursor:1});await close(t);
 ({s:t}=await open('source',dir));await ingest(t,[event()]);
 expect(await command(t,'start',{migrationId:'next-move',cutoff})).toMatchObject({migrationId:'next-move'});
},10000);

test.skipIf(!extensionDirectory)('a local-volume source migrates into an object-storage receiver that later serves on its own',async()=>{
 const objects={backend:'object-local'} as const;
 const {s}=await open('source');let {s:t,dir}=await open('receiver',undefined,{},objects);
 await ingest(s,[event(),event({pathname:'/two'})]);
 const m=await begin(s,t);await transfer(s,t,m);
 // Arrivals during the move reach the receiver through the journal, not the baseline.
 await ingest(s,[event({receivedAt:cutoff+60000,pathname:'/late'})]);await drain(s,t);await equalData(s,t);
 const {cursor}=await command(t,'status');await command(t,'end',{cursor});await close(t);
 t=await AnalyticsStore.open(dir,{memoryLimit:'128MB',maxAttached:4,storage:objects,extensionDirectory});opened.add(t);
 const scope={teamId,siteId:'site-a',start:cutoff-3600000,end:cutoff+3600000,timezone:'UTC'};
 expect((await t.overview(scope)).events).toBe(3);
 expect((await t.overview(scope)).events).toBe((await s.overview(scope)).events);
},60000);
