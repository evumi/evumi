/** Operator-only relay. Credentials stay in a mode-0600 config file; no traffic switching. */
import { statSync } from 'node:fs';
import { migrationHash, type NativeManifest } from '../packages/analytics/src/native-migration';

export type Peer = { url:string; internalSecret:string; migrationSecret:string };
/** Optional transport settings. Defaults match earlier releases except the catch-up interval. */
export type RelayTuning = {
  /** Rows asked for per baseline chunk (1–8192). The source still shrinks a chunk to its 16 MiB limit. */
  chunkRows?:number;
  /** Deadline for one request including its body, before the relay retries it. */
  requestTimeoutMs?:number;
  /** While one team's baseline is copied, already prepared teams are drained at most this often. 0 drains after every chunk. */
  catchUpIntervalMs?:number;
};
export type MigrationConfig = { source:Peer; receiver:Peer; migrationId:string; teamIds:string[]; cutoffUtc:string; followSeconds?:number } & RelayTuning;
export const RELAY_DEFAULTS = { chunkRows:1024, requestTimeoutMs:30000, catchUpIntervalMs:1000 } as const;
export function validateTuning(c:RelayTuning) {
  const within=(v:unknown,min:number,max:number)=>v===undefined||(Number.isInteger(v)&&(v as number)>=min&&(v as number)<=max);
  if(!c||!within(c.chunkRows,1,8192)||!within(c.requestTimeoutMs,1000,600000)||!within(c.catchUpIntervalMs,0,60000))throw new Error('Invalid migration relay tuning');
  return { chunkRows:c.chunkRows??RELAY_DEFAULTS.chunkRows, requestTimeoutMs:c.requestTimeoutMs??RELAY_DEFAULTS.requestTimeoutMs, catchUpIntervalMs:c.catchUpIntervalMs??RELAY_DEFAULTS.catchUpIntervalMs };
}
export type ActionStats = { calls:number; retries:number; ms:number; bytesOut:number; bytesIn:number };
type Status={mode:string;phase:string;cursor:number;cursorHash?:string;ack:number;journalBytes:number;offsets:number[];manifest:NativeManifest;reason?:string};
export class MigrationClient {
  /** Per action: completed calls, retried attempts, wall time including retries and backoff, and JSON bytes each way. Sizes only, never contents. */
  readonly stats:Record<string,ActionStats>={};
  constructor(readonly peer:Peer,private transport:typeof fetch=fetch,private requestTimeoutMs:number=RELAY_DEFAULTS.requestTimeoutMs) {
    const u=new URL(peer.url);
    if(u.username||u.password||u.search||u.hash||u.pathname!=='/migration')throw new Error('Migration endpoint must be /migration without embedded credentials');
    if(u.protocol!=='https:'&&!(u.protocol==='http:'&&['127.0.0.1','[::1]','localhost'].includes(u.hostname)))throw new Error('Use verified HTTPS or a loopback SSH tunnel');
    if(peer.internalSecret.length<32||peer.migrationSecret.length<32||peer.internalSecret===peer.migrationSecret)throw new Error('Separate internal and migration credentials required');
  }
  async call<T=any>(teamId:string,migrationId:string,action:string,fields:Record<string,unknown>={}):Promise<T> {
    const body=JSON.stringify({teamId,migrationId,action,...fields});
    const stats=this.stats[action]??={calls:0,retries:0,ms:0,bytesOut:0,bytesIn:0},started=performance.now();
    try { return await this.attempt<T>(action,body,stats); } finally { stats.ms+=performance.now()-started; }
  }
  private async attempt<T>(action:string,body:string,stats:ActionStats):Promise<T> {
    for(let attempt=0;attempt<9;attempt++) {
      let response:Response|undefined;
      if(attempt)stats.retries++;
      try {response=await this.transport(this.peer.url,{method:'POST',redirect:'error',headers:{'content-type':'application/json','authorization':`Bearer ${this.peer.internalSecret}`,'x-evumi-migration-token':this.peer.migrationSecret},body,signal:AbortSignal.timeout(this.requestTimeoutMs)});}
      catch {if(attempt===8)throw new Error(`Migration transport unavailable during ${action}; rerun the same migration ID to resume`);}
      if(response?.ok){
        // A body cut off mid-transfer is a transport failure like any other and is retried.
        let text:string|undefined;
        try {text=await response.text();}
        catch {if(attempt===8)throw new Error(`Migration transport unavailable during ${action}; rerun the same migration ID to resume`);}
        if(text!==undefined){stats.calls++;stats.bytesOut+=Buffer.byteLength(body);stats.bytesIn+=Buffer.byteLength(text);return JSON.parse(text) as T;}
        response=undefined;
      }
      if(response&&![429,502,503,504].includes(response.status)){
        // Never echo remote responses, row values or endpoints containing credentials.
        throw new Error(`Migration ${action} rejected (HTTP ${response.status}); inspect authenticated status`);
      }
      if(attempt===8)throw new Error(`Migration ${action} retry budget exhausted`);
      await Bun.sleep(Math.min(2000,100*2**attempt));
    }
    throw new Error('Migration transport failed');
  }
}
export function validateConfig(input:unknown):MigrationConfig {
  const c=input as MigrationConfig;
  if(!c||!c.source||!c.receiver||!/^[a-zA-Z0-9_-]{1,200}$/.test(c.migrationId)||!Array.isArray(c.teamIds)||!c.teamIds.length||c.teamIds.length>32
    ||new Set(c.teamIds).size!==c.teamIds.length||c.teamIds.some(t=>typeof t!=='string'||!/^[a-zA-Z0-9_-]{1,200}$/.test(t))
    ||!/^\d{4}-\d{2}-\d{2}T00:00:00(?:\.000)?Z$/.test(c.cutoffUtc)||!Number.isSafeInteger(Date.parse(c.cutoffUtc))
    ||(c.followSeconds!==undefined&&(!Number.isInteger(c.followSeconds)||c.followSeconds<0||c.followSeconds>86400)))throw new Error('Invalid migration configuration');
  if(c.source.url===c.receiver.url)throw new Error('Source and receiver must be different endpoints');
  validateTuning(c);
  return c;
}
const seconds=(ms:number)=>Math.round(ms)/1000;
export async function prepareTeam(source:MigrationClient,receiver:MigrationClient,team:string,id:string,cutoff:number,onProgress:(event:Record<string,unknown>)=>void|Promise<void>=()=>{},tuning:RelayTuning={}) {
  const {chunkRows}=validateTuning(tuning),started=performance.now();
  let mark=started;
  const lap=()=>{const now=performance.now(),ms=now-mark;mark=now;return seconds(ms);};
  const manifest=await source.call<NativeManifest>(team,id,'start',{cutoff});
  await onProgress({stage:'source_manifest',team,tables:manifest.tables.length,rows:manifest.tables.reduce((n,t)=>n+t.count,0),seconds:lap()});
  let state=await receiver.call<Status>(team,id,'receive-start',{manifest});
  await onProgress({stage:'receiver_ready',team,phase:state.phase,seconds:lap()});
  if(state.phase==='baseline') {
    let chunks=0,rows=0,bytes=0,sourceMs=0,receiverMs=0;
    const resumed=state.offsets.some((offset,plan)=>offset>0&&manifest.plans[plan]!.table!=='schema_migrations');
    for(let plan=0;plan<manifest.plans.length;plan++) {
      let offset=state.offsets[plan]!;
      while(offset<manifest.plans[plan]!.count) {
        let at=performance.now();
        const before=source.stats.chunk?.bytesIn??0;
        const chunk=await source.call(team,id,'chunk',{plan,offset,limit:chunkRows});
        sourceMs+=performance.now()-at;at=performance.now();
        const accepted=await receiver.call(team,id,'receive-chunk',{chunk});
        receiverMs+=performance.now()-at;
        if(!Number.isSafeInteger(accepted.offset)||accepted.offset<=offset)throw new Error('Receiver made no baseline progress');
        chunks++;rows+=accepted.offset-offset;bytes+=(source.stats.chunk?.bytesIn??0)-before;
        offset=accepted.offset;await onProgress({stage:'baseline',team,table:manifest.plans[plan]!.table,partition:manifest.plans[plan]!.partition,offset,total:manifest.plans[plan]!.count});
      }
    }
    // Where the copy spent its time: reading from the source, or delivering to and importing on the receiver.
    await onProgress({stage:'baseline_copied',team,resumed,chunks,rows,bytes,seconds:lap(),sourceSeconds:seconds(sourceMs),receiverSeconds:seconds(receiverMs),
      retries:(source.stats.chunk?.retries??0)+(receiver.stats['receive-chunk']?.retries??0)});
    await receiver.call(team,id,'receive-seal');
    await onProgress({stage:'receiver_verified',team,seconds:lap()});
  }else if(state.phase!=='streaming')throw new Error('Receiver baseline is not resumable');
  await source.call(team,id,'seal',{manifestHash:migrationHash(manifest)});
  await onProgress({stage:'team_prepared',team,seconds:lap(),totalSeconds:seconds(performance.now()-started)});
}
/** Drains prepared teams during another team's baseline without paying their round trips after every chunk. */
export function catchUpThrottle(source:MigrationClient,receiver:MigrationClient,id:string,prepared:readonly string[],intervalMs:number) {
  let last=-Infinity;
  return async()=>{
    if(!prepared.length||performance.now()-last<intervalMs)return;
    // One read is at most 32 frames. A round drains each team (bounded), so a longer interval
    // does not cap the catch-up at 32 frames an interval and let the journal reach its limit.
    for(const team of prepared)for(let round=0;round<64;round++)if((await catchUpTeam(source,receiver,team,id)).lag===0)break;
    // Measured from the end of a round, so a slow drain is never followed immediately by another.
    last=performance.now();
  };
}
export async function catchUpTeam(source:MigrationClient,receiver:MigrationClient,team:string,id:string) {
  const target=await receiver.call<Status>(team,id,'status');
  if(target.phase!=='streaming')throw new Error('Migration is not in the streaming phase');
  // read rejects cursors below the source acknowledgement or beyond its tail.
  const {frames,tail,phase}=await source.call(team,id,'read',{after:target.cursor,limit:32});
  if(phase!=='streaming')throw new Error('Migration is not in the streaming phase');
  let cursor=target.cursor;
  if(frames.length){
    const result=await receiver.call(team,id,'apply-many',{frames});
    const last=frames.at(-1);
    if(result.cursor!==last.cursor)throw new Error('Unexpected receiver cursor');
    cursor=result.cursor;await source.call(team,id,'ack',{cursor,hash:last.hash});
  }else if(cursor>0){
    // Recover a lost final acknowledgement even when there are no newer frames.
    await source.call(team,id,'ack',{cursor,hash:target.cursorHash});
  }
  return {team,cursor,observedTail:tail,lag:tail-cursor};
}
export async function run(config:MigrationConfig,log:(event:Record<string,unknown>)=>void=event=>console.log(JSON.stringify(event))) {
  config=validateConfig(config);
  const tuning=validateTuning(config);
  const source=new MigrationClient(config.source,fetch,tuning.requestTimeoutMs),receiver=new MigrationClient(config.receiver,fetch,tuning.requestTimeoutMs),started=performance.now();
  const prepared:string[]=[];
  // Keep completed teams draining while the next team's baseline is copied.
  const drain=catchUpThrottle(source,receiver,config.migrationId,prepared,tuning.catchUpIntervalMs);
  for(const team of config.teamIds){
    await prepareTeam(source,receiver,team,config.migrationId,Date.parse(config.cutoffUtc),async event=>{log(event);await drain();},tuning);
    prepared.push(team);
  }
  log({stage:'baseline_verified',seconds:(performance.now()-started)/1000,teams:config.teamIds.length,source:source.stats,receiver:receiver.stats});
  const until=performance.now()+(config.followSeconds??60)*1000;
  do {
    await Promise.all(config.teamIds.map(async team=>log({stage:'stream',...await catchUpTeam(source,receiver,team,config.migrationId)})));
    if(performance.now()>=until)break;await Bun.sleep(250);
  }while(true);
  log({stage:'relay_stopped',trafficSwitched:false,sourceStillOwnsWrites:true,resumeWithSameConfig:true});
}
if(import.meta.main) {
  try {
    const path=process.env.EVUMI_MIGRATION_CONFIG;if(!path)throw new Error('Set EVUMI_MIGRATION_CONFIG to a private JSON configuration file');
    const file=statSync(path);if(!file.isFile()||(file.mode&0o077)!==0)throw new Error('Migration configuration must be a mode-0600 regular file');
    await run(validateConfig(await Bun.file(path).json()));
  }catch(error){console.error(error instanceof Error?error.message:'Migration relay failed');process.exitCode=1;}
}
