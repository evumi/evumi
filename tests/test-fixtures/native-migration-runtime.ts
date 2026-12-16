// An isolated child process for network, crash and capacity tests. Never part of the production router.
import { AnalyticsStore } from '../../packages/analytics/src/index';
import { migrationRequest } from '../../apps/analytics/src/migration-http';
import { timingSafeEqual } from 'node:crypto';
if(process.env.EVUMI_NATIVE_FIXTURE!=='1')throw new Error('Isolated fixture opt-in required');
const dir=process.env.FIXTURE_DIR!,mode=process.env.FIXTURE_MODE as 'source'|'receiver';
const internal=process.env.FIXTURE_INTERNAL!,secret=process.env.FIXTURE_SECRET!;
const store=await AnalyticsStore.open(dir,{memoryLimit:'192MB',threads:1,maxAttached:8,migration:{mode,minFreeBytes:0}});
const equal=(a:string,b:string)=>a.length===b.length&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const server=Bun.serve({hostname:process.env.FIXTURE_HOST||'127.0.0.1',port:Number(process.env.FIXTURE_PORT||0),maxRequestBodySize:20*1024**2,idleTimeout:120,
 async fetch(request){
  if(new URL(request.url).pathname==='/migration')return migrationRequest(request,store,internal,secret);
  if(!equal(request.headers.get('authorization')||'',`Bearer ${internal}`)||!equal(request.headers.get('x-evumi-migration-token')||'',secret))return new Response('',{status:401});
  try{
   const body=await request.json() as any;
   if(body.action==='ingest'&&mode==='source')return Response.json(await store.ingest(body.batch));
   if(body.action==='report')return Response.json(await store.overview(body.query));
   return new Response('',{status:404});
  }catch{return new Response('Fixture operation failed',{status:500});}
 }});
console.log(JSON.stringify({port:server.port}));
async function close(){await server.stop();await store.close();process.exit(0);}
process.on('SIGTERM',()=>{void close();});
