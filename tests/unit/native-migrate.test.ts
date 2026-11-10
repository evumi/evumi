import { expect, test } from 'bun:test';
import { catchUpTeam, MigrationClient } from '../../scripts/native-migrate';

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

test('baseline relay handles several large batches and follows the accepted offset',async()=>{
 const {prepareTeam}=await import('../../scripts/native-migrate');
 const peer={url:'http://127.0.0.1/migration',internalSecret:'i'.repeat(32),migrationSecret:'m'.repeat(32)};
 const manifest={plans:[{table:'events',partition:'all',count:20000}],tables:[{name:'events'}]};
 const batches:number[]=[];let accepted=0,sealed=false;
 class Source extends MigrationClient {
  override async call<T=any>(_team:string,_id:string,action:string,fields:any={}):Promise<T>{
   if(action==='start')return manifest as T;
   if(action==='chunk'){
    expect(fields.offset).toBe(accepted);expect(fields.limit).toBeLessThanOrEqual(8192);
    // Wide rows may make the source return less than the requested batch.
    const count=Math.min(fields.limit,accepted===0?3000:20000-accepted);
    batches.push(count);return {offset:fields.offset,rows:new Array(count).fill(['value'])} as T;
   }
   if(action==='seal'){expect(sealed).toBe(true);return {} as T;}
   throw Error('Unexpected action');
  }
 }
 class Receiver extends MigrationClient {
  override async call<T=any>(_team:string,_id:string,action:string,fields:any={}):Promise<T>{
   if(action==='receive-start')return {phase:'baseline',offsets:[0]} as T;
   if(action==='receive-chunk'){expect(fields.chunk.offset).toBe(accepted);accepted+=fields.chunk.rows.length;return {offset:accepted} as T;}
   if(action==='receive-seal'){expect(accepted).toBe(20000);sealed=true;return {} as T;}
   throw Error('Unexpected action');
  }
 }
 await prepareTeam(new Source(peer),new Receiver(peer),'team','migration',0);
 expect(batches).toEqual([3000,8192,8192,616]);
});
