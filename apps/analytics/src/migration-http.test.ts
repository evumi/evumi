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
