import { timingSafeEqual } from 'node:crypto';
import { HttpError } from '@evumi/shared';

const equal=(actual:string,expected:string)=>{const a=Buffer.from(actual),b=Buffer.from(expected);return a.length===b.length&&timingSafeEqual(a,b);};
const reply=(body:unknown,status=200)=>Response.json(body,{status,headers:{'cache-control':'no-store'}});
/** `stallMs` bounds the wait for the NEXT part of a body, so a slow link that keeps delivering is not cut off mid-chunk. */
export async function migrationRequest(request:Request,store:{migration(input:unknown):Promise<unknown>},internalSecret:string,migrationSecret:string,stallMs=15000) {
  // Validate both credentials before reading any potentially large request body.
  if(!equal(request.headers.get('authorization')||'',`Bearer ${internalSecret}`)
    || !equal(request.headers.get('x-evumi-migration-token')||'',migrationSecret)) return reply({error:'Unauthorized'},401);
  if(request.method!=='POST')return reply({error:'Method not allowed'},405);
  if(!request.headers.get('content-type')?.startsWith('application/json'))return reply({error:'JSON required'},415);
  const max=16*1024**2+65536,reader=request.body?.getReader();
  if(!reader)return reply({error:'Missing body'},422);
  const parts:Uint8Array[]=[];let size=0,expired=false;
  const stalled=()=>{expired=true;void reader.cancel();};
  let timer=setTimeout(stalled,stallMs);timer.unref();
  try {
    for(;;){const r=await reader.read();if(r.done)break;size+=r.value.byteLength;
      // The body is still bounded by its size limit and by the sender's own request deadline.
      clearTimeout(timer);timer=setTimeout(stalled,stallMs);timer.unref();
      if(size>max){await reader.cancel();return reply({error:'Migration request too large'},413);}parts.push(r.value);}
    if(expired)return reply({error:'Migration body timeout'},408);
    let input:unknown;try{input=JSON.parse(Buffer.concat(parts).toString('utf8'));}catch{return reply({error:'Invalid JSON'},422);}
    return reply(await store.migration(input));
  }catch(error){return reply({error:error instanceof HttpError?error.message:'Native migration operation failed'},error instanceof HttpError?error.status:500);}
  finally{clearTimeout(timer);reader.releaseLock();}
}
