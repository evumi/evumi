import { ControlDatabase } from '@evumi/db';
import { IngestQueue, ImportQueue, Ga4Queue } from '@evumi/queue';
import { config } from '@evumi/shared';
import { resolve, extname } from 'node:path';
import { createApp } from './app';
import { HttpError } from '@evumi/shared';
import { CeImportService } from './ce-imports';
import { ImportService } from './imports';
import { GoogleIntegration } from './google';
import { Ga4Imports } from './ga4';
const cfg = config(), db = new ControlDatabase(cfg.sqlitePath), queue = new IngestQueue(cfg.redisUrl);
const ga4=new Ga4Imports(db,new GoogleIntegration(db,cfg.appUrl),new Ga4Queue(cfg.redisUrl),cfg.importsDir);
ga4.startWorker(cfg.redisUrl);
const imports=new ImportService(db,new ImportQueue(cfg.redisUrl),cfg.importsDir,ga4);
const ceImports=new CeImportService(db,new ImportQueue(cfg.redisUrl),cfg.importsDir,Number(process.env.CE_IMPORT_SPOOL_BYTES||8*1024**3));
async function ceAnalytics(path:string,payload:unknown) {
  const response=await fetch(cfg.analyticsUrl+path,{method:'POST',headers:{authorization:`Bearer ${cfg.internalSecret}`,'content-type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(20000)});
  if(!response.ok)throw new HttpError(response.status,'CE recovery pending');return response.json();
}
const ceTimer=setInterval(()=>{void ceImports.dispatch();void ceImports.recover(ceAnalytics);},2000);void ceImports.dispatch();void ceImports.recover(ceAnalytics);
const dispatchTimer=setInterval(()=>{void imports.dispatch();void ga4.dispatch();},2000);void imports.dispatch();void ga4.dispatch();
let getPeer: (request: Request) => string | undefined = () => undefined;
const app = createApp(cfg, db, queue, request => getPeer(request),imports,ga4,ceImports);
const dist = resolve('apps/web/dist/client');
const serverEntry = resolve('apps/web/dist/server/server.js');
const ssr = await Bun.file(serverEntry).exists() ? (await import(serverEntry)).default : null;
app.get('/*', async ({ request }) => {
  const url = new URL(request.url);
  let pathname: string;
  try { pathname = decodeURIComponent(url.pathname); } catch { return new Response('Bad request', { status: 400 }); }
  if (pathname.startsWith('/api/')) return new Response('Not found', { status: 404 });
  const file = resolve(dist, `.${pathname}`);
  if (file.startsWith(`${dist}/`) && extname(file) && await Bun.file(file).exists()) {
    return new Response(Bun.file(file), { headers: { 'cache-control': pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache' } });
  }
  if (ssr) return ssr.fetch(request);
  return new Response('Evumi API is running. Start the web development server on port 3000, or run bun run build.', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
});
app.listen({ port: cfg.port, hostname: process.env.BIND_HOST || '127.0.0.1',maxRequestBodySize:512*1024*1024,idleTimeout:60 });
getPeer = request => app.server?.requestIP(request)?.address;
console.log(`Evumi app listening on ${cfg.port}`);
let stopping = false;
async function stop() { if (stopping) return; stopping = true; clearInterval(dispatchTimer);clearInterval(ceTimer);await app.stop(); await ga4.close();await imports.close();await ceImports.close();await queue.close(); db.close(); }
process.on('SIGTERM', () => { void stop(); }); process.on('SIGINT', () => { void stop(); });
