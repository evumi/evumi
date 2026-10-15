import { createApiKey,listApiKeys,revokeApiKey,authenticateApiKey,apiKeySite,ApiRateLimitError,propertyKeys } from '@evumi/db';
import { sitesApi } from './sites-api';
import { validStatsQuery, type StatsV1Endpoint } from '@evumi/shared';
import type { Ga4Imports } from './ga4';
import { GoogleIntegration } from './google';
import { geoLookup } from './geoip';
import { Elysia } from 'elysia';
import { readEvent } from '@evumi/plausible-compat';
import { ControlDatabase, sitePreferences, savePreferences, updateGeneral, excludes, saveGoal, deleteGoal, siteGoals, siteMembers, saveSiteMember, removeSiteMember } from '@evumi/db';
import { createAuth } from '@evumi/auth/server';
import { IngestQueue } from '@evumi/queue';
import { trackerAsset, trackerPackageFilename, trackerPackagePath } from '@evumi/tracker-assets';
import { HttpError, object, string, validTimezone, validateReport, validDimension, type config, type Receipt } from '@evumi/shared';
import { dimensions, peerAddress, visitorId } from './identity';
import type { CeImportService } from './ce-imports';
import type { ImportService } from './imports';
type Config = ReturnType<typeof config>;
const eventHeaders = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'Content-Type', 'cache-control': 'no-store' };

export function createApp(cfg: Config, db: ControlDatabase, queue: IngestQueue, getPeer: (request: Request) => string | undefined = () => undefined, imports?:ImportService, ga4?:Ga4Imports, ceImports?:CeImportService) {
  const auth = createAuth(db, cfg);
  const google = ga4?.google || new GoogleIntegration(db,cfg.appUrl);
  const locate = geoLookup(process.env.IP_GEOLOCATION_DB);
  async function user(request: Request) {
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) throw new HttpError(401, 'Please sign in');
    return session.user;
  }
  async function analytics(path: string, payload?: unknown) {
    let response: Response;
    try {
      response = await fetch(`${cfg.analyticsUrl}${path}`, { method: payload ? 'POST' : 'GET', headers: { authorization: `Bearer ${cfg.internalSecret}`, 'content-type': 'application/json' }, body: payload ? JSON.stringify(payload) : undefined, signal: AbortSignal.timeout(20000) });
    } catch { throw new HttpError(503, 'Analytics service is unavailable'); }
    if (!response.ok) { const error=await response.json().catch(()=>({})) as {error?:string}; const exposed=[400,404,409,413,422].includes(response.status);throw new HttpError(exposed?response.status:503,exposed?error.error||'Invalid analytics query':'Analytics query could not be completed'); }
    return response.json();
  }
  async function legacyStats(request:Request,endpoint:StatsV1Endpoint,set:{headers:Record<string,unknown>}) {
    set.headers['cache-control']='no-store';set.headers['content-type']='application/json; charset=utf-8';
    const access=authenticateApiKey(db,request.headers.get('authorization'));
    set.headers['x-ratelimit-limit']='600';set.headers['x-ratelimit-remaining']=String(access.remaining);set.headers['x-ratelimit-reset']=String(Math.ceil(access.resetAt/1000));
    const search=new URL(request.url).searchParams;
    if(new Set(search.keys()).size!==Array.from(search.keys()).length)throw new HttpError(400,'Repeated query parameters are not supported');
    const site=apiKeySite(db,access,string(search.get('site_id'),'site_id',253));
    return analytics('/stats/v1',{teamId:site.teamId,siteId:site.id,timezone:site.timezone,endpoint,params:Object.fromEntries(search),goals:siteGoals(db,site.id)});
  }
  const app = new Elysia({ aot: false })
    .onBeforeHandle(({ request }) => {
      const path = new URL(request.url).pathname;
      if (path === '/api/event' || !['POST','PUT','PATCH','DELETE'].includes(request.method)) return;
      const origin = request.headers.get('origin');
      if (origin && origin !== new URL(cfg.appUrl).origin) return new Response('Forbidden origin', { status: 403 });
    })
    .onError(({ error, code, set, request }) => {
      if (new URL(request.url).pathname === '/api/event') Object.assign(set.headers, eventHeaders);
      set.status = error instanceof HttpError ? error.status : code==='PARSE'||code==='VALIDATION'?400:code==='NOT_FOUND'?404:500;
      if(error instanceof ApiRateLimitError)set.headers['retry-after']=String(error.retryAfter);
      return { error: error instanceof HttpError ? error.message : code==='PARSE'||code==='VALIDATION'?'Invalid request':code==='NOT_FOUND'?'Route not found':'Request could not be completed' };
    })
    .get('/health/live', () => ({ status: 'ok', service: 'evumi', version: '0.1.0' }))
    .get('/health/ready', async ({ set }) => {
      try { await queue.health(); await analytics('/health'); return { status: 'ready' }; }
      catch { set.status = 503; return { status: 'not-ready' }; }
    })
    .all('/api/auth/*', ({ request }) => auth.handler(request), { parse: () => ({}) })
    .options('/api/event', () => new Response(null, { status: 204, headers: eventHeaders }))
    .post('/api/event', async ({ request }) => {
      const input = await readEvent(request);
      const ua = request.headers.get('user-agent') || '';
      if (/bot\b|crawler|spider|HeadlessChrome/i.test(ua)) return new Response(null, { status: 202, headers: { ...eventHeaders, 'x-plausible-dropped': '1' } });
      const now = Date.now(), salts = db.salts(now);
      const ip = peerAddress(request, getPeer(request), cfg.trustProxy);
      const geo = locate(ip);
      const { domains, ...data } = input;
      const seen = new Set<string>();
      const receipts: Receipt[] = [];
      for (const domain of domains) {
        const site = db.resolveDomain(domain);
        if (!site || seen.has(site.id)) continue;
        seen.add(site.id);
        if (excludes(sitePreferences(db,site.id),input,ip)) continue;
        receipts.push({ ...data, ...dimensions(input, ua), ...geo, id: crypto.randomUUID(), sequence: db.nextSequence(), receivedAt: now, siteId: site.id, teamId: site.teamId, visitorId: visitorId(salts[0], site.domain, ip, ua), previousVisitorId: visitorId(salts[1], site.domain, ip, ua) });
      }
      await queue.enqueue(receipts);
      return new Response(null, { status: 202, headers: { ...eventHeaders, ...(receipts.length ? {} : { 'x-plausible-dropped': '1' }) } });
    }, { parse: () => ({}) })
    .get('/js/:name', async ({ params }) => {
      const path = trackerAsset(params.name);
      if (!path || !await Bun.file(path).exists()) throw new HttpError(404, 'Tracker asset not found');
      return new Response(Bun.file(path), { headers: { 'content-type': params.name === 'LICENSE' ? 'text/plain' : 'application/javascript', 'cache-control': 'public, max-age=3600', 'x-content-type-options': 'nosniff' } });
    })
    .get('/sdk/:name',async({params})=>{
      if(params.name!==trackerPackageFilename)throw new HttpError(404,'SDK package not found');
      const file=Bun.file(trackerPackagePath);
      if(!await file.exists())throw new HttpError(503,'Build the tracker SDK package before downloading');
      return new Response(file,{headers:{'content-type':'application/gzip','content-disposition':`attachment; filename="${trackerPackageFilename}"`,'cache-control':'public, max-age=0, must-revalidate','x-content-type-options':'nosniff'}});
    })
    .get('/api/sites/:id/google',async({request,params})=>google.status((await user(request)).id,params.id))
    .post('/api/sites/:id/google/connect',async({request,params})=>google.start((await user(request)).id,params.id))
    .get('/api/sites/:id/google/properties',async({request,params})=>google.properties((await user(request)).id,params.id))
    .put('/api/sites/:id/google/property',async({request,params,body})=>google.selectProperty((await user(request)).id,params.id,object(body).property))
    .delete('/api/sites/:id/google',async({request,params})=>google.disconnect((await user(request)).id,params.id))
    .post('/api/sites/:id/seo',async({request,params,body})=>google.report((await user(request)).id,params.id,body))
    .get('/api/sites/:id/ga4',async({request,params})=>google.status((await user(request)).id,params.id,'ga4'))
    .post('/api/sites/:id/ga4/connect',async({request,params})=>google.start((await user(request)).id,params.id,'ga4'))
    .delete('/api/sites/:id/ga4',async({request,params})=>google.disconnect((await user(request)).id,params.id,'ga4'))
    .get('/api/sites/:id/ga4/properties',async({request,params,query})=>{if(!ga4)throw new HttpError(503,'GA4 import service unavailable');return ga4.properties((await user(request)).id,params.id,query.pageToken);})
    .post('/api/sites/:id/ga4/info',async({request,params,body})=>{if(!ga4)throw new HttpError(503,'GA4 import service unavailable');return ga4.info((await user(request)).id,params.id,object(body).property);})
    .post('/api/sites/:id/ga4/preview',async({request,params,body})=>{if(!ga4)throw new HttpError(503,'GA4 import service unavailable');return ga4.preview((await user(request)).id,params.id,body,analytics);})
    .post('/api/sites/:id/ga4/import',async({request,params,body})=>{if(!ga4)throw new HttpError(503,'GA4 import service unavailable');return ga4.create((await user(request)).id,params.id,body,analytics);})
    .get('/api/sites/:id/ce-imports',async({request,params})=>{if(!ceImports)throw new HttpError(503,'CE service unavailable');return ceImports.list((await user(request)).id,params.id,analytics);})
    .post('/api/sites/:id/ce-imports',async({request,params})=>{if(!ceImports)throw new HttpError(503,'CE service unavailable');return ceImports.metadata((await user(request)).id,params.id,request);},{parse:()=>({})})
    .put('/api/sites/:id/ce-imports/:runId/files/:filename',async({request,params,query})=>{if(!ceImports)throw new HttpError(503,'CE service unavailable');return ceImports.upload((await user(request)).id,params.id,params.runId,params.filename,query.offset===undefined?NaN:Number(query.offset),request);},{parse:()=>({})})
    .post('/api/sites/:id/ce-imports/:runId/complete',async({request,params})=>{if(!ceImports)throw new HttpError(503,'CE service unavailable');return ceImports.complete((await user(request)).id,params.id,params.runId);})
    .get('/api/sites/:id/ce-imports/:runId/configuration',async({request,params})=>{
      if(!ceImports)throw new HttpError(503,'CE service unavailable');
      return ceImports.configuration((await user(request)).id,params.id,params.runId,'preview',undefined,analytics);
    })
    .post('/api/sites/:id/ce-imports/:runId/configuration/:action',async({request,params,body})=>{
      if(!ceImports)throw new HttpError(503,'CE service unavailable');
      if(!['apply','rollback'].includes(params.action))throw new HttpError(404,'CE configuration action not found');
      return ceImports.configuration((await user(request)).id,params.id,params.runId,params.action as 'apply'|'rollback',body,analytics);
    })
    .post('/api/sites/:id/ce-imports/:runId/:action',async({request,params})=>{
      if(!ceImports)throw new HttpError(503,'CE service unavailable');
      if(!['preview','publish','revoke','retry'].includes(params.action))throw new HttpError(404,'CE action not found');
      return ceImports.action((await user(request)).id,params.id,params.runId,params.action as 'preview'|'publish'|'revoke'|'retry',analytics);
    })
    .get('/api/sites/:id/imports',async({request,params})=>{if(!imports)throw new HttpError(503,'Import service unavailable');return imports.list((await user(request)).id,params.id,analytics);})
    .post('/api/sites/:id/imports',async({request,params,body})=>{if(!imports)throw new HttpError(503,'Import service unavailable');return imports.create((await user(request)).id,params.id,body);})
    .put('/api/sites/:id/imports/:runId/upload',async({request,params})=>{if(!imports)throw new HttpError(503,'Import service unavailable');return imports.upload((await user(request)).id,params.id,params.runId,request);},{parse:()=>({})})
    .post('/api/sites/:id/imports/report',async({request,params,body})=>{if(!imports)throw new HttpError(503,'Import service unavailable');return imports.report((await user(request)).id,params.id,body,analytics);})
    .post('/api/sites/:id/imports/:runId/:action',async({request,params})=>{
      if(!imports)throw new HttpError(503,'Import service unavailable');
      if(!['preview','publish','revoke','retry'].includes(params.action))throw new HttpError(404,'Import action not found');
      return imports.action((await user(request)).id,params.id,params.runId,params.action as 'preview'|'publish'|'revoke'|'retry',analytics);
    })
    .get('/api/integrations/google/callback',async({request,query})=>Response.redirect(await google.callbackResult((await user(request)).id,query),303))
    .get('/api/teams/:teamId/api-keys',async({request,params,set})=>{set.headers['cache-control']='no-store';return listApiKeys(db,(await user(request)).id,params.teamId);})
    .post('/api/teams/:teamId/api-keys',async({request,params,body,set})=>{set.headers['cache-control']='no-store';return createApiKey(db,(await user(request)).id,params.teamId,body);})
    .delete('/api/teams/:teamId/api-keys/:keyId',async({request,params})=>revokeApiKey(db,(await user(request)).id,params.teamId,params.keyId))
    .use(sitesApi(db,cfg.authSecret,site=>analytics('/properties',{siteId:site.id,teamId:site.teamId,timezone:site.timezone,start:0,end:Date.now()}) as Promise<string[]>))
    .post('/api/v2/query',async({request,body,set})=>{
      set.headers['cache-control']='no-store';
      const access=authenticateApiKey(db,request.headers.get('authorization'));
      set.headers['x-ratelimit-limit']='600';set.headers['x-ratelimit-remaining']=String(access.remaining);set.headers['x-ratelimit-reset']=String(Math.ceil(access.resetAt/1000));
      const query=validStatsQuery(body),site=apiKeySite(db,access,query.site_id);
      return analytics('/stats/query',{teamId:site.teamId,siteId:site.id,timezone:site.timezone,query,goals:siteGoals(db,site.id)});
    })
    .get('/api/v1/stats/realtime/visitors',({request,set})=>legacyStats(request,'realtime',set))
    .get('/api/v1/stats/aggregate',({request,set})=>legacyStats(request,'aggregate',set))
    .get('/api/v1/stats/breakdown',({request,set})=>legacyStats(request,'breakdown',set))
    .get('/api/v1/stats/timeseries',({request,set})=>legacyStats(request,'timeseries',set))
    .get('/api/public-config', () => ({ allowSignup: cfg.allowSignup }))
    .get('/api/me', async ({ request }) => {
      const who = await user(request); const teams = db.teams(who.id);
      return { user: { id: who.id, name: who.name, email: who.email }, teams, sites: teams.flatMap(t => db.sites(who.id, t.id)) };
    })
    .post('/api/teams', async ({ request, body }) => {
      const who = await user(request), input = object(body);
      return db.createTeam(who.id, string(input.name, 'team name', 100));
    })
    .post('/api/sites', async ({ request, body }) => {
      const who = await user(request), input = object(body);
      return db.createSite(who.id, string(input.teamId,'team'), string(input.domain,'domain',253), validTimezone(input.timezone));
    })
    .post('/api/sites/:id/report', async ({request,params,body}) => {
      const who=await user(request), site=db.site(who.id,params.id),input=object(body);
      const scope=validateReport({...input,goalDefinitions:undefined,teamId:site.teamId,siteId:site.id,timezone:site.timezone});
      if(scope.filters?.some(f=>f.dimension==='goal')) { scope.goalDefinitions=siteGoals(db,site.id); if(scope.filters.some(f=>f.dimension==='goal'&&f.values.some(id=>!scope.goalDefinitions!.some(g=>g.id===id))))throw new HttpError(404,'目标已删除或不属于当前站点，请移除该筛选'); }
      if (input.report === 'details') return analytics('/details',{...scope,options:object(input.options)});
      if (input.report === 'session-timeline') return analytics('/session-timeline',{...scope,sessionId:input.sessionId});
      if (input.report === 'overview') return analytics('/overview',scope);
      if (input.report === 'goals') return analytics('/goals',{...scope,goals:siteGoals(db,site.id)});
      if (input.report === 'funnel') return analytics('/funnel',{...scope,definition:input.definition});
      if (input.report === 'explore') return analytics('/explore',{...scope,journey:input.journey});
      if (input.report === 'properties') { const keys=await analytics('/properties',scope) as string[];return propertyKeys(db,site.id,keys); }
      return analytics('/breakdown',{...scope,dimension:validDimension(input.dimension),limit:input.limit??9,search:input.search??'',offset:input.offset??0});
    })
    .get('/api/sites/:id/overview', async ({ request, params, query }) => {
      const who = await user(request), site = db.site(who.id, params.id);
      const end = Number(query.end || Date.now()), start = Number(query.start || end - 30 * 86400000);
      return analytics('/overview', validateReport({ teamId: site.teamId, siteId: site.id, timezone: site.timezone, start, end, includeImported: query.includeImported === undefined ? undefined : query.includeImported === "true" ? true : query.includeImported === "false" ? false : query.includeImported }));
    })
    .get('/api/sites/:id/summary', async ({ request, params }) => {
      const who = await user(request), site = db.site(who.id, params.id), end = Date.now();
      return analytics('/summary', { teamId: site.teamId, siteId: site.id, timezone: site.timezone, start: end - 86400000, end });
    })
    .get('/api/sites/:id/funnels', async ({request,params})=>db.funnels((await user(request)).id,params.id))
    .post('/api/sites/:id/funnels', async ({request,params,body})=>{const i=object(body);return db.saveFunnel((await user(request)).id,params.id,{name:i.name,definition:i.definition});})
    .put('/api/sites/:id/funnels/:funnelId', async ({request,params,body})=>{const i=object(body);return db.saveFunnel((await user(request)).id,params.id,{id:params.funnelId,version:Number(i.version),name:i.name,definition:i.definition});})
    .delete('/api/sites/:id/funnels/:funnelId', async ({request,params})=>db.archiveFunnel((await user(request)).id,params.id,params.funnelId))
    .get('/api/sites/:id/goals', async ({ request, params }) => {
      const who = await user(request); db.site(who.id, params.id);
      return siteGoals(db,params.id);
    })
    .post('/api/sites/:id/goals', async ({request,params,body})=>saveGoal(db,(await user(request)).id,params.id,body))
    .put('/api/sites/:id/goals/:goalId', async ({request,params,body})=>saveGoal(db,(await user(request)).id,params.id,body,params.goalId))
    .delete('/api/sites/:id/goals/:goalId', async ({request,params})=>deleteGoal(db,(await user(request)).id,params.id,params.goalId))
    .get('/api/sites/:id/settings',async({request,params})=>{const who=await user(request),site=db.site(who.id,params.id);return {site,preferences:sitePreferences(db,site.id),canManage:['owner','admin'].includes(db.teamRole(who.id,site.teamId)),aliases:db.sqlite.query('SELECT domain FROM site_domains WHERE site_id=? AND domain!=?').all(site.id,site.domain),demo:db.sqlite.query('SELECT dataset,event_count eventCount FROM demo_datasets WHERE site_id=?').get(site.id)};})
    .put('/api/sites/:id/settings/general',async({request,params,body})=>updateGeneral(db,(await user(request)).id,params.id,body))
    .put('/api/sites/:id/settings/preferences',async({request,params,body})=>savePreferences(db,(await user(request)).id,params.id,body))
    .get('/api/sites/:id/settings/properties',async({request,params})=>{const who=await user(request),site=db.site(who.id,params.id);return propertyKeys(db,site.id,await analytics('/properties',{siteId:site.id,teamId:site.teamId,timezone:site.timezone,start:0,end:Date.now()}) as string[],true);})
    .get('/api/sites/:id/settings/people',async({request,params})=>siteMembers(db,(await user(request)).id,params.id))
    .post('/api/sites/:id/settings/people',async({request,params,body})=>saveSiteMember(db,(await user(request)).id,params.id,body))
    .delete('/api/sites/:id/settings/people/:userId',async({request,params})=>removeSiteMember(db,(await user(request)).id,params.id,params.userId));

  return app;
}
