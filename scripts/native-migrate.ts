/** Operator-only relay. Credentials stay in a mode-0600 config file; no traffic switching. */
import { statSync } from 'node:fs';
import { migrationHash, type NativeManifest } from '../packages/analytics/src/native-migration';

export type Peer = { url:string; internalSecret:string; migrationSecret:string };
export type MigrationConfig = { source:Peer; receiver:Peer; migrationId:string; teamIds:string[]; cutoffUtc:string; followSeconds?:number };
type Status={mode:string;phase:string;cursor:number;cursorHash?:string;ack:number;journalBytes:number;offsets:number[];manifest:NativeManifest;reason?:string};
export class MigrationClient {
  constructor(readonly peer:Peer,private transport:typeof fetch=fetch) {
    const u=new URL(peer.url);
    if(u.username||u.password||u.search||u.hash||u.pathname!=='/migration')throw new Error('Migration endpoint must be /migration without embedded credentials');
    if(u.protocol!=='https:'&&!(u.protocol==='http:'&&['127.0.0.1','[::1]','localhost'].includes(u.hostname)))throw new Error('Use verified HTTPS or a loopback SSH tunnel');
    if(peer.internalSecret.length<32||peer.migrationSecret.length<32||peer.internalSecret===peer.migrationSecret)throw new Error('Separate internal and migration credentials required');
  }
  async call<T=any>(teamId:string,migrationId:string,action:string,fields:Record<string,unknown>={}):Promise<T> {
    const body=JSON.stringify({teamId,migrationId,action,...fields});
    for(let attempt=0;attempt<9;attempt++) {
      let response:Response|undefined;
      try {response=await this.transport(this.peer.url,{method:'POST',redirect:'error',headers:{'content-type':'application/json','authorization':`Bearer ${this.peer.internalSecret}`,'x-evumi-migration-token':this.peer.migrationSecret},body,signal:AbortSignal.timeout(30000)});}
      catch {if(attempt===8)throw new Error(`Migration transport unavailable during ${action}; rerun the same migration ID to resume`);}
      if(response?.ok)return await response.json() as T;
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
  return c;
}
export async function prepareTeam(source:MigrationClient,receiver:MigrationClient,team:string,id:string,cutoff:number,onProgress:(event:Record<string,unknown>)=>void|Promise<void>=()=>{}) {
  const manifest=await source.call<NativeManifest>(team,id,'start',{cutoff});
  await onProgress({stage:'source_manifest',team,tables:manifest.tables.length});
  let state=await receiver.call<Status>(team,id,'receive-start',{manifest});
  await onProgress({stage:'receiver_ready',team,phase:state.phase});
  if(state.phase==='baseline') {
    for(let plan=0;plan<manifest.plans.length;plan++) {
      let offset=state.offsets[plan]!;
      while(offset<manifest.plans[plan]!.count) {
        // Bound cross-region round trips; the source also caps wide chunks at 16 MiB.
        const chunk=await source.call(team,id,'chunk',{plan,offset,limit:8192});
        const accepted=await receiver.call(team,id,'receive-chunk',{chunk});
        if(!Number.isSafeInteger(accepted.offset)||accepted.offset<=offset)throw new Error('Receiver made no baseline progress');
        offset=accepted.offset;await onProgress({stage:'baseline',team,table:manifest.plans[plan]!.table,partition:manifest.plans[plan]!.partition,offset,total:manifest.plans[plan]!.count});
      }
    }
    await receiver.call(team,id,'receive-seal');
  }else if(state.phase!=='streaming')throw new Error('Receiver baseline is not resumable');
  await source.call(team,id,'seal',{manifestHash:migrationHash(manifest)});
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
  const source=new MigrationClient(config.source),receiver=new MigrationClient(config.receiver),started=performance.now();
  const prepared:string[]=[];
  for(const team of config.teamIds){
    await prepareTeam(source,receiver,team,config.migrationId,Date.parse(config.cutoffUtc),async event=>{
      log(event);
      // Keep completed teams draining while the next team's baseline is copied.
      for(const ready of prepared)await catchUpTeam(source,receiver,ready,config.migrationId);
    });
    prepared.push(team);
  }
  log({stage:'baseline_verified',seconds:(performance.now()-started)/1000,teams:config.teamIds.length});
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
