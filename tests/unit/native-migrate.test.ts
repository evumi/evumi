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
