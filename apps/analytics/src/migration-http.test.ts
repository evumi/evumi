import { expect,test } from 'bun:test';
import { migrationRequest } from './migration-http';
const secret='a'.repeat(32),extra='b'.repeat(32);
test('migration transport checks separate authentication before parsing, bounds input, and hides internal errors',async()=>{
 let calls=0;const store={async migration(input:unknown){calls++;return input;}};
 const request=(body:string,headers:Record<string,string>={})=>new Request('http://localhost/migration',{method:'POST',headers:{'content-type':'application/json',...headers},body});
 expect((await migrationRequest(request('broken'),store,secret,extra)).status).toBe(401);
 expect((await migrationRequest(request('{}',{'authorization':`Bearer ${secret}`}),store,secret,extra)).status).toBe(401);
 expect(calls).toBe(0);
 const headers={'authorization':`Bearer ${secret}`,'x-evumi-migration-token':extra};
 expect((await migrationRequest(request('broken',headers),store,secret,extra)).status).toBe(422);
 expect((await migrationRequest(request('x'.repeat(17*1024**2),headers),store,secret,extra)).status).toBe(413);
 const good=await migrationRequest(request('{"action":"status"}',headers),store,secret,extra);expect(await good.json()).toEqual({action:'status'});expect(good.headers.get('cache-control')).toBe('no-store');
 const failed=await migrationRequest(request('{}',headers),{async migration(){throw new Error('private contents');}},secret,extra);
 expect(failed.status).toBe(500);expect(await failed.text()).not.toContain('private contents');
});

test('a body that keeps arriving is not cut off, and one that stalls is',async()=>{
 const headers={'content-type':'application/json','authorization':`Bearer ${secret}`,'x-evumi-migration-token':extra};
 const store={async migration(input:unknown){return input;}};
 const text=JSON.stringify({action:'receive-chunk',chunk:'x'.repeat(4000)}),encoded=new TextEncoder().encode(text);
 const body=(parts:number,gap:number,finish=true)=>new ReadableStream<Uint8Array>({async start(controller){
  const size=Math.ceil(encoded.length/parts);
  for(let n=0;n<parts;n++){await Bun.sleep(gap);controller.enqueue(encoded.slice(n*size,(n+1)*size));}
  if(finish)controller.close();
 }});
 // Eight parts 60 ms apart take about half a second in total, several times the 150 ms stall window.
 const slow=await migrationRequest(new Request('http://localhost/migration',{method:'POST',headers,body:body(8,60)}),store,secret,extra,150);
 expect(slow.status).toBe(200);expect(await slow.json()).toEqual(JSON.parse(text));
 const started=Date.now();
 const stalled=await migrationRequest(new Request('http://localhost/migration',{method:'POST',headers,body:body(2,10,false)}),store,secret,extra,150);
 expect(stalled.status).toBe(408);expect(Date.now()-started).toBeLessThan(2000);
},10000);
