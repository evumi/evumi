import { expect, test } from 'bun:test';
import { catchUpTeam, catchUpThrottle, prepareTeam, validateConfig, validateTuning, MigrationClient } from '../../scripts/native-migrate';

test('relay recovers a committed delta group after its response is lost',async()=>{
 let cursor=0,ack=0,loseResponse=true;
 const acknowledged:number[]=[];
 class Source extends MigrationClient {
  override async call<T=any>(_team:string,_id:string,action:string,fields:any={}):Promise<T>{
   if(action==='status')return {phase:'streaming',ack} as T;
   if(action==='read')return {tail:3,phase:'streaming',frames:[1,2,3].filter(n=>n>fields.after).map(n=>({cursor:n,hash:'hash-'+n}))} as T;
   if(action==='ack'){expect(fields.cursor).toBeLessThanOrEqual(cursor);expect(fields.hash).toBe('hash-'+fields.cursor);ack=fields.cursor;acknowledged.push(ack);return {ack} as T;}
   throw new Error('Unexpected action');
  }
 }
 class Receiver extends MigrationClient {
  override async call<T=any>(_team:string,_id:string,action:string,fields:any={}):Promise<T>{
   if(action==='status')return {phase:'streaming',cursor,cursorHash:'hash-'+cursor} as T;
   if(action==='apply-many'){for(const frame of fields.frames){expect(frame.cursor).toBe(cursor+1);cursor++;}if(loseResponse)throw new Error('interrupted');return {cursor} as T;}
   throw new Error('Unexpected action');
  }
 }
 const peer={url:'http://127.0.0.1/migration',internalSecret:'i'.repeat(32),migrationSecret:'m'.repeat(32)};
 const s=new Source(peer),t=new Receiver(peer);
 await expect(catchUpTeam(s,t,'team','id')).rejects.toThrow('interrupted');
 expect(cursor).toBe(3);expect(acknowledged).toEqual([]);
 loseResponse=false;expect(await catchUpTeam(s,t,'team','id')).toMatchObject({cursor:3,lag:0});
 expect(acknowledged).toEqual([3]);
});

const peer={url:'http://127.0.0.1/migration',internalSecret:'i'.repeat(32),migrationSecret:'m'.repeat(32)};
test('prepared teams are drained on an interval instead of after every baseline chunk',async()=>{
 const calls:string[]=[];
 class Fake extends MigrationClient {
  override async call<T=any>(team:string,_id:string,action:string):Promise<T>{
   calls.push(team+':'+action);
   return (action==='status'?{phase:'streaming',cursor:0}:{frames:[],tail:0,phase:'streaming'}) as T;
  }
 }
 const s=new Fake(peer),t=new Fake(peer),prepared=['one','two'];
 // Zero keeps the earlier behaviour: a full round after every progress event.
 const always=catchUpThrottle(s,t,'id',prepared,0);for(let n=0;n<50;n++)await always();
 expect(calls.filter(c=>c==='one:status').length).toBe(50);expect(calls.filter(c=>c==='two:read').length).toBe(50);
 calls.length=0;
 const spaced=catchUpThrottle(s,t,'id',prepared,60000);for(let n=0;n<50;n++)await spaced();
 expect(calls).toEqual(['one:status','one:read','two:status','two:read']);
 calls.length=0;
 const short=catchUpThrottle(s,t,'id',prepared,40);await short();await short();await Bun.sleep(60);await short();
 expect(calls.filter(c=>c==='one:status').length).toBe(2);
 // Nothing to drain while the first team is copied.
 calls.length=0;await catchUpThrottle(s,t,'id',[],0)();expect(calls).toEqual([]);
});
test('a catch-up round drains a prepared team instead of reading one batch an interval',async()=>{
 let behind=3,reads=0;
 class Lagging extends MigrationClient {
  override async call<T=any>(_team:string,_id:string,action:string):Promise<T>{
   if(action==='status')return {phase:'streaming',cursor:0} as T;
   reads++;return {frames:[],tail:behind>0?behind--:0,phase:'streaming'} as T;
  }
 }
 const s=new Lagging(peer),t=new Lagging(peer);
 await catchUpThrottle(s,t,'id',['one'],60000)();
 // Three reads still behind, the fourth at the tail: one round, not four intervals.
 expect(reads).toBe(4);
});

test('the relay asks for the configured chunk size and reports where each stage spent its time',async()=>{
 const manifest={version:1,migrationId:'id',teamId:'team',cutoff:0,tables:[{name:'events',columns:[{name:'id',type:'VARCHAR'}],count:5}],
  plans:[{table:'events',partition:'history',count:5},{table:'events',partition:'hot',count:0}]};
 const limits:number[]=[];let offset=0;
 class Source extends MigrationClient {
  override async call<T=any>(_team:string,_id:string,action:string,fields:any={}):Promise<T>{
   if(action==='start')return manifest as T;
   if(action==='chunk'){limits.push(fields.limit);return {plan:fields.plan,offset:fields.offset,rows:Array(Math.min(fields.limit,5-fields.offset)).fill(['x'])} as T;}
   if(action==='seal')return {} as T;
   throw new Error('Unexpected action');
  }
 }
 class Receiver extends MigrationClient {
  override async call<T=any>(_team:string,_id:string,action:string,fields:any={}):Promise<T>{
   if(action==='receive-start')return {phase:'baseline',offsets:[0,0]} as T;
   if(action==='receive-chunk'){offset=fields.chunk.offset+fields.chunk.rows.length;return {offset} as T;}
   if(action==='receive-seal')return {} as T;
   throw new Error('Unexpected action');
  }
 }
 const events:Record<string,any>[]=[];
 await prepareTeam(new Source(peer),new Receiver(peer),'team','id',0,event=>{events.push(event);},{chunkRows:2});
 expect(limits).toEqual([2,2,2]);
 expect(events.map(e=>e.stage)).toEqual(['source_manifest','receiver_ready','baseline','baseline','baseline','baseline_copied','receiver_verified','team_prepared']);
 expect(events.find(e=>e.stage==='baseline_copied')).toMatchObject({team:'team',chunks:3,rows:5,resumed:false,seconds:expect.any(Number),sourceSeconds:expect.any(Number),receiverSeconds:expect.any(Number)});
 expect(events.at(-1)).toMatchObject({totalSeconds:expect.any(Number)});
 // Earlier relays always asked for 1,024 rows; that stays the default.
 limits.length=0;offset=0;await prepareTeam(new Source(peer),new Receiver(peer),'team','id',0);expect(limits).toEqual([1024]);
});

test('relay tuning is bounded and a response cut off mid-body is retried',async()=>{
 expect(validateTuning({})).toEqual({chunkRows:1024,requestTimeoutMs:30000,catchUpIntervalMs:1000});
 for(const bad of [{chunkRows:0},{chunkRows:8193},{requestTimeoutMs:999},{catchUpIntervalMs:-1},{chunkRows:1.5}])expect(()=>validateTuning(bad)).toThrow('Invalid migration relay tuning');
 const config={source:peer,receiver:{...peer,url:'http://localhost/migration'},migrationId:'id',teamIds:['team'],cutoffUtc:'2026-10-30T00:00:00Z'};
 expect(validateConfig({...config,chunkRows:4096,requestTimeoutMs:120000})).toMatchObject({chunkRows:4096});
 expect(()=>validateConfig({...config,chunkRows:100000})).toThrow('Invalid migration relay tuning');
 let attempts=0;
 const transport=Object.assign(async()=>{
  if(++attempts===1)return new Response(new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode('{"phase":'));controller.error(new Error('connection reset'));}}));
  return Response.json({phase:'streaming'});
 },{preconnect:fetch.preconnect}) as typeof fetch;
 const client=new MigrationClient(peer,transport);
 const status:unknown=await client.call('team','id','status');expect(status).toEqual({phase:'streaming'});
 expect(attempts).toBe(2);
 expect(client.stats.status).toMatchObject({calls:1,retries:1,bytesIn:21});
 expect(client.stats.status!.bytesOut).toBeGreaterThan(0);
});
