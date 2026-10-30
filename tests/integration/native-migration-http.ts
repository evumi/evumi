/** Explicitly invoked rehearsal against disposable LOCAL copies, with independent owner processes. */
import assert from 'node:assert/strict';
import { chmodSync,cpSync,mkdirSync,mkdtempSync,writeFileSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { Receipt } from '@evumi/shared';
import { MigrationClient,prepareTeam,catchUpTeam,type Peer } from '../../scripts/native-migrate';

if(process.env.EVUMI_MIGRATION_REHEARSAL!=='1')throw new Error('Explicit isolated-rehearsal flag required');
const root=mkdtempSync(join(tmpdir(),'evumi-native-http-'));chmodSync(root,0o700);
const sourceDir=join(root,'source'),receiverDir=join(root,'receiver');mkdirSync(sourceDir);mkdirSync(receiverDir);
if(process.env.EVUMI_REHEARSAL_ANALYTICS)cpSync(process.env.EVUMI_REHEARSAL_ANALYTICS,sourceDir,{recursive:true});
const teams=(process.env.EVUMI_REHEARSAL_TEAMS||'fixture-team').split(',');
const internal=randomUUID(),secret=randomUUID(),migrationId=process.env.EVUMI_REHEARSAL_RESUME_ID||randomUUID(),cutoff=Date.UTC(2026,9,30);
const loadSeconds=Number(process.env.EVUMI_REHEARSAL_SECONDS||30),offeredRPS=Number(process.env.EVUMI_REHEARSAL_RPS||10),batchSize=16;
const log=(event:object)=>console.log(JSON.stringify(event));
const externalPeers=process.env.EVUMI_REHEARSAL_PEERS ? await Bun.file(process.env.EVUMI_REHEARSAL_PEERS).json() as Record<'source'|'receiver',Peer> : undefined;
type Child={process?:ReturnType<typeof Bun.spawn>;peer:Peer;client:MigrationClient;port:number};
const children=new Set<Child>();
// Use the exact running Bun executable; do not depend on a shell, PATH aliases or global installs.
async function start(mode:'source'|'receiver',dir:string,port=0):Promise<Child>{
 if(externalPeers){const peer=externalPeers[mode];return {peer,client:new MigrationClient(peer),port:Number(new URL(peer.url).port)};}
 const proc=Bun.spawn([process.execPath,'--smol',resolve(import.meta.dir,'../test-fixtures/native-migration-runtime.ts')],{cwd:resolve(import.meta.dir,'../..'),env:{...process.env,EVUMI_NATIVE_FIXTURE:'1',FIXTURE_DIR:dir,FIXTURE_MODE:mode,FIXTURE_PORT:String(port),FIXTURE_INTERNAL:internal,FIXTURE_SECRET:secret},stdout:'pipe',stderr:'inherit'});
 const reader=proc.stdout.getReader();let line='';
 while(!line.includes('\n')){const part=await reader.read();if(part.done)throw new Error('Fixture exited before ready');line+=new TextDecoder().decode(part.value);}
 reader.releaseLock();const actualPort=JSON.parse(line.split('\n')[0]!).port as number;
 const peer={url:`http://127.0.0.1:${actualPort}/migration`,internalSecret:internal,migrationSecret:secret};
 const child={process:proc,peer,client:new MigrationClient(peer),port:actualPort};children.add(child);return child;
}
async function stop(child:Child,kill=false){if(!child.process)return;child.process.kill(kill?'SIGKILL':'SIGTERM');await child.process.exited;children.delete(child);}
async function fixture(child:Child,body:unknown){const r=await fetch(child.peer.url.replace('/migration','/fixture'),{method:'POST',headers:{'content-type':'application/json','authorization':`Bearer ${child.peer.internalSecret}`,'x-evumi-migration-token':child.peer.migrationSecret},body:JSON.stringify(body),signal:AbortSignal.timeout(30000)});assert.equal(r.status,200);return r.json();}
const site='isolated-'+randomUUID(),firstTeam=teams[0]!;let sequence=1;
const makeEvent=(n:number):Receipt=>({id:randomUUID(),teamId:firstTeam,siteId:site,sequence:String(sequence++),receivedAt:n%4===0?cutoff-1000-n:cutoff+1000+n,
 visitorId:'visitor-'+n%64,previousVisitorId:'visitor-'+n%64,name:'pageview',hostname:'migration.test',pathname:'/page/'+n%7,props:{n:String(n)},interactive:true,referrer:'',source:'',utmSource:'',utmMedium:'',utmCampaign:'',utmContent:'',utmTerm:'',browser:'Firefox',os:'Linux',device:'Desktop',country:'',trackerVersion:1,scrollDepth:null,engagementTime:0,revenue:null});
const metrics:any={root,migrationId,historicalCopy:!!process.env.EVUMI_REHEARSAL_ANALYTICS,externalOwners:!!externalPeers,offeredRPS,batchSize,offeredEvents:0,committedEvents:0,maxOutstanding:0,writeMs:[],reportMs:[],lag:[],failures:[],receiverKilled:false,sourceKilled:false};
let source:Child|undefined,target:Child|undefined,timer:ReturnType<typeof setInterval>|undefined,loadStopped=false;
const requests=new Set<Promise<void>>();let reportTimer:ReturnType<typeof setInterval>|undefined,reportBusy=false;
const reportProbe=async()=>{if(!source||reportBusy||loadStopped)return;reportBusy=true;const at=performance.now();try{await fixture(source,{action:'report',query:{teamId:firstTeam,siteId:site,start:cutoff-86400000,end:cutoff+86400000,timezone:'UTC'}});metrics.reportMs.push(performance.now()-at);}catch{metrics.failures.push('source report failed');}finally{reportBusy=false;}};
try{
 source=await start('source',sourceDir);log({stage:'source_ready'});target=await start('receiver',receiverDir);log({stage:'receiver_ready'});
 await fixture(source,{action:'ingest',batch:{id:randomUUID(),teamId:firstTeam,events:Array.from({length:128},(_,n)=>makeEvent(n))}});
 const liveStart=performance.now();let eventN=128;
 timer=setInterval(()=>{
  if(loadStopped)return;
  if(requests.size>=100){metrics.failures.push('independent offered load exceeded in-flight budget');loadStopped=true;return;}
  const events=Array.from({length:batchSize},()=>makeEvent(eventN++));metrics.offeredEvents+=events.length;
  const at=performance.now();const request=fixture(source!,{action:'ingest',batch:{id:randomUUID(),teamId:firstTeam,events}}).then(()=>{metrics.committedEvents+=events.length;metrics.writeMs.push(performance.now()-at);}).catch(()=>{metrics.failures.push('source ingest failed');}).finally(()=>requests.delete(request));
  requests.add(request);metrics.maxOutstanding=Math.max(metrics.maxOutstanding,requests.size);
 },1000/offeredRPS);
 reportTimer=setInterval(()=>{const p=reportProbe().finally(()=>requests.delete(p));requests.add(p);},1000);
 const baseStart=performance.now();
 for(const team of teams){
  log({stage:'baseline_started',team});let chunks=0;
  // Drop a successful chunk acknowledgement and kill the receiver. The relay retries the exact chunk against the restarted process.
  let interrupted=false;const realFetch=fetch;
  const transport:typeof fetch=Object.assign(async(input:any,init:any)=>{
   const response=await realFetch(input,init);const body=JSON.parse(init.body);
   if(!externalPeers&&!interrupted&&body.action==='receive-chunk'&&response.ok&&++chunks===2){
    interrupted=true;metrics.receiverKilled=true;const port=target!.port;await stop(target!,true);target=await start('receiver',receiverDir,port);throw new Error('Injected lost chunk acknowledgement');
   }
   return response;
  },fetch);
  const receiverClient=new MigrationClient(target.peer,transport);
  await prepareTeam(source.client,receiverClient,team,migrationId,cutoff,event=>log({...event,elapsedSeconds:(performance.now()-baseStart)/1000}));
  log({stage:'team_baseline_verified',team,seconds:(performance.now()-baseStart)/1000});
 }
 metrics.baselineSeconds=(performance.now()-baseStart)/1000;
 if(externalPeers&&process.env.EVUMI_REHEARSAL_PAUSE_RELAY_SECONDS)await Bun.sleep(Number(process.env.EVUMI_REHEARSAL_PAUSE_RELAY_SECONDS)*1000);
 const streamUntil=Math.max(liveStart+loadSeconds*1000,performance.now()+(externalPeers?180000:60000));
 while(performance.now()<streamUntil){
  await Promise.all(teams.map(async team=>{const result=await catchUpTeam(source!.client,target!.client,team,migrationId);metrics.lag.push({...result,at:performance.now()-liveStart});log({stage:"stream",...result});}));
  const at=performance.now();await fixture(source,{action:'report',query:{teamId:firstTeam,siteId:site,start:cutoff-86400000,end:cutoff+86400000,timezone:'UTC'}});metrics.reportMs.push(performance.now()-at);
  await Bun.sleep(100);
 }
 const endAt=performance.now()-liveStart;
 const stable=metrics.lag.filter((x:any)=>x.team===firstTeam&&x.at>=endAt-30000);
 metrics.onlineCatchUp={samples:stable.length,maxLag:Math.max(...stable.map((x:any)=>x.lag)),spanMs:stable.length?stable.at(-1).at-stable[0].at:0};
 assert.ok(stable.length>=3&&metrics.onlineCatchUp.spanMs>=20000&&metrics.onlineCatchUp.maxLag<=8,'Source did not remain caught up under continuing offered load');
 loadStopped=true;clearInterval(timer);if(reportTimer)clearInterval(reportTimer);await Promise.all(requests);assert.deepEqual(metrics.failures,[]);assert.equal(metrics.offeredEvents,metrics.committedEvents);
 // A real owner-process crash AFTER baseline completion must preserve the captured tail.
 if(!externalPeers){const sourcePort=source.port;await stop(source,true);source=await start('source',sourceDir,sourcePort);metrics.sourceKilled=true;}
 const tailStart=performance.now();
 for(const team of teams){
  for(;;){const lag=await catchUpTeam(source.client,target.client,team,migrationId);log({stage:'tail',...lag});if(lag.lag===0)break;}
  const sourceFingerprints: {cursor:number;tables:Record<string,unknown>}=await source.client.call(team,migrationId,'fingerprints');
  const targetFingerprints: {cursor:number;tables:Record<string,unknown>}=await target.client.call(team,migrationId,'fingerprints');assert.deepEqual(targetFingerprints,sourceFingerprints);
  metrics.verifiedTables=(metrics.verifiedTables||0)+Object.keys(sourceFingerprints.tables).length;
 }
 metrics.tailSeconds=(performance.now()-tailStart)/1000;
 const query={teamId:firstTeam,siteId:site,start:cutoff-86400000,end:cutoff+86400000,timezone:'UTC'};
 const a=await fixture(source,{action:'report',query}),b=await fixture(target,{action:'report',query});
 const compare=(actual:any,expected:any,path='$'):void=>{
  if(typeof actual==='number'&&typeof expected==='number'&&(!Number.isInteger(actual)||!Number.isInteger(expected))){assert.ok(Number.isFinite(actual)&&Number.isFinite(expected)&&Math.abs(actual-expected)<=1e-9,`Report floating-point mismatch at ${path}`);return;}
  if(actual&&expected&&typeof actual==='object'&&typeof expected==='object'){assert.deepEqual(Object.keys(actual).sort(),Object.keys(expected).sort());for(const key of Object.keys(expected))compare(actual[key],expected[key],path+'.'+key);return;}
  assert.deepEqual(actual,expected,`Report mismatch at ${path}`);
 };
 compare(b,a);metrics.reportFloatTolerance=1e-9;
 metrics.validated=true;
}catch(error){metrics.validated=false;metrics.failures.push(error instanceof Error?error.message:'rehearsal failure');throw error;}
finally{
 loadStopped=true;if(timer)clearInterval(timer);if(reportTimer)clearInterval(reportTimer);await Promise.allSettled(requests);
 for(const child of children)await stop(child);
 const percentiles=(xs:number[])=>{const a=[...xs].sort((a,b)=>a-b);return {n:a.length,p50:a[Math.floor(a.length*.5)]||0,p95:a[Math.floor(a.length*.95)]||0,max:a.at(-1)||0};};
 metrics.writeLatency=percentiles(metrics.writeMs);metrics.reportLatency=percentiles(metrics.reportMs);
 writeFileSync(join(root,'result.json'),JSON.stringify(metrics,null,2),{mode:0o600});
 log({stage:'result',path:join(root,'result.json'),validated:metrics.validated,verifiedTables:metrics.verifiedTables,offeredEvents:metrics.offeredEvents,committedEvents:metrics.committedEvents,baselineSeconds:metrics.baselineSeconds,tailSeconds:metrics.tailSeconds,writeLatency:metrics.writeLatency,reportLatency:metrics.reportLatency,receiverKilled:metrics.receiverKilled,sourceKilled:metrics.sourceKilled,onlineCatchUp:metrics.onlineCatchUp});
}
