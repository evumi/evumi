import { beforeAll, expect, test } from 'bun:test';

// Explicit opt-in; this test adds data only to the dedicated local fixture site.
const base = (process.env.EVUMI_TEST_BASE_URL || process.env.MIZU_TEST_BASE_URL);
const enabled = Boolean(base && process.env.BOOTSTRAP_EMAIL && process.env.BOOTSTRAP_PASSWORD);
const integration = test.skipIf(!enabled);
let cookie = '', siteId = '', domain = '', siteTimezone = 'UTC';
async function call(path: string, init: RequestInit = {}) {
  return fetch(`${base}${path}`, { ...init, headers: { cookie, ...init.headers } });
}
beforeAll(async () => {
  if (!enabled) return;
  if (!/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(base!)) throw new Error('Integration suite only targets localhost');
  const login = await call('/api/auth/sign-in/email', { method: 'POST', headers: { 'content-type': 'application/json', origin: base! }, body: JSON.stringify({ email: process.env.BOOTSTRAP_EMAIL, password: process.env.BOOTSTRAP_PASSWORD }) });
  if (!login.ok) throw new Error(`Fixture login failed: ${login.status}`);
  cookie = login.headers.getSetCookie().map(s => s.split(';')[0]).join('; ');
  const me = await (await call('/api/me')).json();
  const site = me.sites.find((s: { domain: string }) => s.domain === (process.env.EVUMI_TEST_DOMAIN || 'demo.evumi.test'));
  if (!site) throw new Error('Dedicated demo.evumi.test fixture is required');
  siteId = site.id; domain = site.domain; siteTimezone = site.timezone;
});
integration('Docker serves SSR, original tracker, CORS and protected APIs', async () => {
  expect((await call('/')).status).toBe(200);
  const js = await call('/js/script.local.manual.tagged-events.js');
  expect(js.status).toBe(200);
  const source = await js.text();
  expect(source).toContain('Plausible'); expect(source).not.toContain('COMPILE_');
  expect((await call('/js/../../etc/passwd')).status).not.toBe(200);
  const sdk=await fetch(`${base}/sdk/evumi-tracker-0.1.0.tgz`);
  expect(sdk.status).toBe(200);expect(sdk.headers.get('content-disposition')).toContain('evumi-tracker-0.1.0.tgz');
  const archive=new Uint8Array(await sdk.arrayBuffer());expect(Array.from(archive.slice(0,2))).toEqual([31,139]);
  expect(archive.length).toBeGreaterThan(1000);
  expect((await fetch(`${base}/sdk/README.md`)).status).toBe(404);
  const unauthorized = await fetch(`${base}/api/sites/${siteId}/overview`);
  expect(unauthorized.status).toBe(401);
  const preflight = await fetch(`${base}/api/event`, { method: 'OPTIONS', headers: { origin: 'https://example.com' } });
  expect(preflight.status).toBe(204); expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
  const crossOrigin = await call('/api/sites', { method: 'POST', headers: { origin: 'https://attacker.test', 'content-type': 'application/json' }, body: '{}' });
  expect(crossOrigin.status).toBe(403);
});
integration('deployed AI skill download matches preview and the footer points to the package version', async () => {
  const path=`/api/sites/${siteId}/settings/integration-skill`;
  expect((await fetch(`${base}${path}/download`)).status).toBe(401);
  const preview=await call(path);expect(preview.status).toBe(200);
  const data=await preview.json();
  const context=JSON.parse(data.markdown.match(/```json\n([\s\S]+?)\n```/)[1]);
  expect(context).toMatchObject({siteId,domain,mcpEndpoint:base+'/api/mcp'});
  expect((await fetch(context.sdkInstallUrl)).status).toBe(200);
  const download=await call(path+'/download');expect(download.status).toBe(200);
  expect(download.headers.get('content-disposition')).toContain('SKILL.md');
  expect(await download.text()).toBe(data.markdown);
  const html=await(await call('/login')).text();
  const metadata=await import('../../package.json');
  expect(html).toContain(`https://github.com/evumi/evumi/releases/tag/v${metadata.default.version}`);
});

integration('event -> BullMQ -> DuckDB -> authenticated reports retains identical real clicks', async () => {
  const start = Date.now() - 60000, end = Date.now() + 60000;
  const report = async () => (await call(`/api/sites/${siteId}/overview?start=${start}&end=${end}`)).json();
  const before = await report();
  const eventName = `Integration-${crypto.randomUUID().slice(0,8)}`;
  for (const name of ['pageview',eventName,eventName]) {
    const response = await fetch(`${base}/api/event`, { method: 'POST', headers: { 'content-type': 'text/plain', 'user-agent': 'Mozilla/5.0 EvumiIntegration/1.0' }, body: JSON.stringify({ n: name, u: `https://${domain}/integration?utm_source=integration`, d: domain, p: { plan: 'pro' } }) });
    expect(response.status).toBe(202);
  }
  let current = before;
  for (let i = 0; i < 40; i++) { current = await report(); if (current.events >= before.events + 3) break; await Bun.sleep(100); }
  expect(current.pageviews).toBe(before.pageviews + 1);
  expect(current.events).toBe(before.events + 3);
  const received = current.eventNames.find((r: { name: string }) => r.name === eventName);
  expect(received?.events).toBe(2);
  expect(current.rawOnly).toBe(true);
}, 15000);
integration('report filters, versioned funnels and journeys use authenticated site scope',async()=>{
 const payload={start:Date.now()-86400000,end:Date.now()+1000,interval:'hour'};
 const post=async(body:unknown)=>call(`/api/sites/${siteId}/report`,{method:'POST',headers:{'content-type':'application/json',origin:base!},body:JSON.stringify({...payload,...body as object})});
 const report=await post({report:'breakdown',dimension:'page',search:'/integration'});expect(report.status).toBe(200);
 expect((await report.json()).rows.some((r:{name:string})=>r.name==='/integration')).toBe(true);
 const missing=await post({report:'overview',filters:[{dimension:'page',operator:'is',values:['/does-not-exist-in-this-fixture']}]});expect((await missing.json()).visitors).toBe(0);
 const definition={mode:'sequential',windowMinutes:0,counting:'sessions',steps:['/integration','/integration'].map(value=>({name:value,kind:'page',match:'exact',value}))};
 const create=await call(`/api/sites/${siteId}/funnels`,{method:'POST',headers:{'content-type':'application/json',origin:base!},body:JSON.stringify({name:'Integration temporary funnel',definition})});expect(create.status).toBe(200);const funnel=await create.json();
 try{
 const result=await post({report:'funnel',definition});expect(result.status).toBe(200);expect((await result.json()).steps[0].count).toBeGreaterThan(0);
 const journey=await post({report:'explore',journey:{direction:'forward',path:[{kind:'page',value:'/integration'}]}});expect(journey.status).toBe(200);expect((await journey.json()).total).toBeGreaterThan(0);
 const update=await call(`/api/sites/${siteId}/funnels/${funnel.id}`,{method:'PUT',headers:{'content-type':'application/json',origin:base!},body:JSON.stringify({...funnel,name:'Renamed integration funnel'})});expect(update.status).toBe(200);expect((await update.json()).version).toBe(2);
 }finally{expect((await call(`/api/sites/${siteId}/funnels/${funnel.id}`,{method:'DELETE',headers:{origin:base!}})).status).toBe(200);}
});

integration('Plausible upload -> durable outbox -> BullMQ -> preview/publish/report/revoke',async()=>{
 const path=`/api/sites/${siteId}/imports`,ids:string[]=[];
 const post=async(url:string,body:unknown={})=>call(url,{method:'POST',headers:{'content-type':'application/json',origin:base!},body:JSON.stringify(body)});
 const contents='date,visitors,visits,pageviews,bounces,visit_duration\n2001-01-01,10,12,20,3,120\n';
 const create=async()=>{
  const res=await post(path,{filename:'imported_visitors_20010101_20010101.csv',bytes:Buffer.byteLength(contents),timezone:siteTimezone});expect(res.status).toBe(200);
  const id=(await res.json()).id;ids.push(id);
  const upload=await call(`${path}/${id}/upload`,{method:'PUT',headers:{origin:base!,'content-type':'application/octet-stream'},body:contents});expect(upload.status).toBe(200);
  let state='queued';for(let i=0;i<100;i++){
   const list=await call(path);expect(list.status).toBe(200);state=(await list.json()).find((r:any)=>r.id===id)?.state;
   if(state==='ready'||state==='failed')break;await Bun.sleep(100);
  }expect(state).toBe('ready');return id;
 };
 try{
  expect((await fetch(`${base}${path}`,{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).status).toBe(401);
  const id=await create(),preview=await post(`${path}/${id}/preview`);expect(preview.status).toBe(200);expect((await preview.json()).canPublish).toBe(true);
  const query={dataset:'imported_visitors',startDate:'2001-01-01',endDate:'2001-01-01',timezone:siteTimezone,groupBy:['date']};
  expect((await (await post(`${path}/report`,query)).json()).totals.matched_rows).toBe('0');
  expect((await post(`${path}/${id}/publish`)).status).toBe(200);
  const report=await post(`${path}/report`,query);expect(report.status).toBe(200);expect((await report.json()).totals).toMatchObject({visitors:'10',pageviews:'20',visits:'12'});
  const scope={report:'overview',start:Date.UTC(2000,11,31),end:Date.UTC(2001,0,3)};
  const merged=await post(`/api/sites/${siteId}/report`,scope);expect(merged.status).toBe(200);
  expect(await merged.json()).toMatchObject({visitors:10,pageviews:20,visits:12,bounceRate:25,visitDuration:10,rawOnly:false});
  expect((await (await post(`/api/sites/${siteId}/report`,{...scope,includeImported:false})).json()).pageviews).toBe(0);
  expect((await post(`/api/sites/${siteId}/report`,{...scope,includeImported:'false'})).status).toBe(400);
  const duplicate=await create();expect((await post(`${path}/${duplicate}/publish`)).status).toBe(409);
  expect((await post(`${path}/${id}/revoke`)).status).toBe(200);
  expect((await (await post(`${path}/report`,query)).json()).totals.matched_rows).toBe('0');
  expect((await (await post(`/api/sites/${siteId}/report`,scope)).json()).pageviews).toBe(0);
 }finally{
  for(const id of ids){const response=await post(`${path}/${id}/revoke`);expect([200,409]).toContain(response.status);}
 }
},30000);

integration('CE directory -> resumable upload -> BullMQ owner -> preview/publish/revoke over authenticated HTTP', async () => {
 const {mkdtemp,readFile,rm}=await import('node:fs/promises'),{join}=await import('node:path'),{tmpdir}=await import('node:os');
 const {exportCePackage}=await import('../../packages/imports/src/ce-package'),{sha}=await import('../../packages/imports/src/ce-schema'),{targetCeFixture}=await import('../fixtures/ce-snapshot');
 const directory=await mkdtemp(join(tmpdir(),'evumi-ce-http-')),path=`/api/sites/${siteId}/ce-imports`;let id='',configApplied=false;
 const post=async(url:string,body:unknown={})=>call(url,{method:'POST',headers:{'content-type':'application/json',origin:base!},body:JSON.stringify(body)});
 try {
  const fixture=targetCeFixture(),goalName='CE configuration fixture '+crypto.randomUUID();
  fixture.config.tables.goals=[{id:'101',site_id:'1',event_name:goalName,page_path:null,display_name:goalName,scroll_threshold:-1,custom_props:{}}];
  for(const rows of Object.values(fixture.rows))for(const row of rows)for(const key of ['timestamp','start','date'])if(typeof row[key]==='string')row[key]=(row[key] as string).replace(/^2024/,'2002').replace(/^2023/,'2001');
  for(const row of fixture.config.tables.site_imports!)for(const key of ['start_date','end_date'])row[key]=(row[key] as string).replace(/^2023/,'2001');
  const manifest=await exportCePackage({source:fixture.source,directory,snapshotId:'http-ce-fixture',siteIds:['1'],version:'v3.2.1',frozenSnapshot:true});
  const text=await readFile(join(directory,'manifest.json'),'utf8'),input={manifestText:text,manifestChecksum:sha(text),sourceSiteId:'1',timezone:'UTC',start:Date.UTC(2002,0,1),end:Date.UTC(2002,0,3)};
  expect((await fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)})).status).toBe(401);
  expect((await call(path,{method:'POST',headers:{origin:'https://foreign.test','content-type':'application/json'},body:JSON.stringify(input)})).status).toBe(403);
  const create=await post(path,input);expect(create.status).toBe(200);id=(await create.json()).id;
  expect((await post(`${path}/${id}/complete`)).status).toBe(409);
  for(const f of [manifest.config,...manifest.files]) {
   const bytes=new Uint8Array(await readFile(join(directory,f.filename)));
   const response=await call(`${path}/${id}/files/${encodeURIComponent(f.filename)}?offset=0`,{method:'PUT',headers:{origin:base!,'content-type':'application/octet-stream'},body:bytes});
   expect(response.status).toBe(200);expect((await response.json()).verified).toBe(true);
  }
  expect((await post(`${path}/${id}/complete`)).status).toBe(200);
  let state='';for(let i=0;i<100;i++) {const list=await call(path);expect(list.status).toBe(200);state=(await list.json()).find((r:any)=>r.id===id)?.state;if(['ready','failed'].includes(state))break;await Bun.sleep(100);}
  expect(state).toBe('ready');const preview=await post(`${path}/${id}/preview`);expect(preview.status).toBe(200);expect(await preview.json()).toMatchObject({canPublish:true,summary:{events:'6',sessions:'2',uncertain_order_sessions:'1'}});
  const configPath=`${path}/${id}/configuration`;
  expect((await fetch(base+configPath)).status).toBe(401);
  const config=await call(configPath);expect(config.status).toBe(200);const plan=(await config.json()).preview;
  expect(plan.items.find((i:any)=>i.key==='goal:101').state).toBe('add');
  const apply=await post(configPath+'/apply',{token:plan.token,keys:['goal:101']});expect(apply.status).toBe(200);configApplied=true;
  expect((await apply.json()).application.state).toBe('applied');
  expect((await (await call(`/api/sites/${siteId}/goals`)).json()).some((g:any)=>g.name===goalName)).toBe(true);
  expect((await post(configPath+'/apply',{token:plan.token,keys:['goal:101']})).status).toBe(200);
  expect((await post(configPath+'/rollback')).status).toBe(200);configApplied=false;
  expect((await (await call(`/api/sites/${siteId}/goals`)).json()).some((g:any)=>g.name===goalName)).toBe(false);
  const report=()=>post(`/api/sites/${siteId}/report`,{report:'overview',start:input.start,end:input.end});
  expect((await (await report()).json()).pageviews).toBe(0);
  expect((await post(`${path}/${id}/publish`)).status).toBe(200);
  expect((await (await report()).json()).pageviews).toBe(3);
  expect((await post(`${path}/${id}/revoke`)).status).toBe(200);
  expect((await (await report()).json()).pageviews).toBe(0);
 } finally {if(configApplied)await post(`${path}/${id}/configuration/rollback`);if(id)await post(`${path}/${id}/revoke`);await rm(directory,{recursive:true,force:true});}
},30000);

integration('rich goals preserve authenticated rules through ingestion, filters and funnel templates',async()=>{
 const suffix=crypto.randomUUID().slice(0,8),eventName=`GoalFixture-${suffix}`,path=`/goal-fixture-${suffix}/a`,start=Date.now()-1000,end=Date.now()+60000;
 const headers={'content-type':'application/json',origin:base!};
 const post=(path:string,body:unknown)=>call(path,{method:'POST',headers,body:JSON.stringify(body)});
 const ids:string[]=[];
 try {
  for(const rule of [
   {name:`Fixture ${suffix} purchase`,kind:'event',value:eventName,customProps:{plan:'pro'}},
   {name:`Fixture ${suffix} scroll`,kind:'page',value:`/goal-fixture-${suffix}/*`,scrollThreshold:90},
  ]) {const r=await post(`/api/sites/${siteId}/goals`,rule);expect(r.status).toBe(200);const goal=await r.json();ids.push(goal.id);expect(goal).toMatchObject(rule);}
  for(const data of [{n:'pageview'},{n:eventName,p:{plan:'free'}},{n:eventName,p:{plan:'pro'}},{n:'engagement',sd:89},{n:'engagement',sd:90}]) {
   const r=await fetch(`${base}/api/event`,{method:'POST',headers:{'content-type':'text/plain','user-agent':`Mozilla/5.0 GoalFixture/${suffix}`},body:JSON.stringify({d:domain,u:`https://${domain}${path}`,...data})});expect(r.status).toBe(202);
  }
  const report=(body:unknown)=>post(`/api/sites/${siteId}/report`,{start,end,includeImported:false,...body as object});
  let goals:any[]=[];
  for(let i=0;i<40;i++){const r=await report({report:'goals'});expect(r.status).toBe(200);goals=await r.json();if(goals.find(g=>g.id===ids[1])?.visitors===1)break;await Bun.sleep(100);}
  expect(goals.find(g=>g.id===ids[0])).toMatchObject({visitors:1,events:1});expect(goals.find(g=>g.id===ids[1])).toMatchObject({visitors:1,events:null});
  // An arbitrary client-side rule must never override the stored site rule.
  const r=await report({report:'overview',filters:[{dimension:'goal',operator:'is',values:[ids[0]]}],goalDefinitions:[{id:ids[0],name:'forged',kind:'event',value:'pageview'}]});expect(r.status).toBe(200);expect(await r.json()).toMatchObject({visitors:1,events:1,pageviews:0});
  const {goalToFunnelStep}=await import('@evumi/shared');
  const funnel=await report({report:'funnel',definition:{mode:'strict',windowMinutes:0,counting:'sessions',steps:ids.map(id=>goalToFunnelStep(goals.find(g=>g.id===id)))}});expect(funnel.status).toBe(200);expect((await funnel.json()).steps.map((s:any)=>s.count)).toEqual([1,1]);
  expect((await report({report:'overview',filters:[{dimension:'goal',operator:'is',values:['another-sites-goal']}]})).status).toBe(404);
 } finally {for(const id of ids)expect((await call(`/api/sites/${siteId}/goals/${id}`,{method:'DELETE',headers})).status).toBe(200);}
},15000);


integration('public Stats v2 keys enforce Bearer authentication, scoped access and immediate revocation',async()=>{
 const me=await (await call('/api/me')).json(),site=me.sites.find((s:any)=>s.id===siteId),basePath=`/api/teams/${site.teamId}/api-keys`;
 const create=await call(basePath,{method:'POST',headers:{'content-type':'application/json',origin:base!},body:JSON.stringify({name:'Integration Stats API',siteIds:[siteId],expiresAt:Date.now()+600000})});
 expect(create.status).toBe(200);expect(create.headers.get('cache-control')).toBe('no-store');const key=await create.json();
 const request={site_id:domain,metrics:['visitors','pageviews'],date_range:'day'};
 const query=(body:unknown,token=key.token)=>fetch(`${base}/api/v2/query`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${token}`},body:JSON.stringify(body)});
 try {
  const response=await query(request);expect(response.status).toBe(200);expect(response.headers.get('cache-control')).toBe('no-store');expect(response.headers.get('x-ratelimit-limit')).toBe('600');
  const payload=await response.json();expect(payload.results).toHaveLength(1);expect(payload.results[0].metrics.every((n:unknown)=>typeof n==='number')).toBe(true);expect(payload.query.site_id).toBe(domain);
  expect((await call('/api/v2/query',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(request)})).status).toBe(401);
  expect((await query({...request,site_id:'not-in-this-team.test'})).status).toBe(404);
  expect((await query({...request,metrics:['not_a_metric']})).status).toBe(400);
  expect((await query({...request,filters:[['matches','event:page',['(']]]})).status).toBe(400);
  const paginated=await query({...request,dimensions:['visit:country','event:page'],include:{total_rows:true},pagination:{limit:1,offset:0}});expect(paginated.status).toBe(200);const page=await paginated.json();expect(page.results.length).toBeLessThanOrEqual(1);expect(typeof page.meta.total_rows).toBe('number');
  const listed=await (await call(basePath)).json();expect(listed.find((k:any)=>k.id===key.id).token).toBeUndefined();expect(JSON.stringify(listed).includes(key.token)).toBe(false);
 } finally {expect((await call(basePath+'/'+key.id,{method:'DELETE',headers:{origin:base!}})).status).toBe(200);}
 expect((await query(request)).status).toBe(401);
});

integration('public Stats v1 serves legacy wire formats and shares scoped revocable Bearer keys',async()=>{
 const {statsDate}=await import('@evumi/shared'),today=statsDate(Date.now(),siteTimezone);
 const me=await (await call('/api/me')).json(),site=me.sites.find((s:any)=>s.id===siteId),path=`/api/teams/${site.teamId}/api-keys`;
 const created=await call(path,{method:'POST',headers:{'content-type':'application/json',origin:base!},body:JSON.stringify({name:'Integration Stats v1',siteIds:[siteId],expiresAt:Date.now()+600000})});expect(created.status).toBe(200);const key=await created.json();
 const query=(endpoint:string,params:Record<string,string>={})=>fetch(`${base}/api/v1/stats/${endpoint}?`+new URLSearchParams({site_id:domain,period:'day',date:today,...params}),{headers:{authorization:`Bearer ${key.token}`}});
 try {
  const aggregate=await query('aggregate',{metrics:'visitors,pageviews,bounce_rate',compare:'previous_period'});expect(aggregate.status).toBe(200);expect(aggregate.headers.get('cache-control')).toBe('no-store');expect(aggregate.headers.get('x-ratelimit-limit')).toBe('600');
  const data=await aggregate.json();expect(data.results.visitors.value).toBeGreaterThan(0);expect(typeof data.results.visitors.comparison_value).toBe('number');expect(typeof data.results.visitors.change).toBe('number');
  const ts=await query('timeseries',{metrics:'pageviews,visit_duration'});expect(ts.status).toBe(200);const series=await ts.json();expect(series.results).toHaveLength(24);expect(series.results.every((r:any)=>typeof r.date==='string'&&typeof r.pageviews==='number')).toBe(true);
  const grouped=await query('breakdown',{property:'visit:browser_version',limit:'2'});expect(grouped.status).toBe(200);const groups=await grouped.json();expect(groups.results.length).toBeLessThanOrEqual(2);expect(groups.results.length).toBeGreaterThan(0);expect(groups.results.every((r:any)=>typeof r.browser==='string'&&typeof r.browser_version==='string'&&typeof r.visitors==='number')).toBe(true);
  const realtime=await query('realtime/visitors');expect(realtime.status).toBe(200);expect(realtime.headers.get('content-type')).toContain('application/json');expect(await realtime.json()).toBeGreaterThan(0);
  const filtered=await query('aggregate',{filters:'event:page==/integration'});expect(filtered.status).toBe(200);expect((await filtered.json()).results.visitors.value).toBeGreaterThan(0);
  expect((await query('aggregate',{filters:'event:page=/integration'})).status).toBe(400);
  expect((await query('breakdown',{property:'event:hostname'})).status).toBe(400);
  expect((await query('aggregate',{site_id:'outside-this-team.test'})).status).toBe(404);
  expect((await call('/api/v1/stats/aggregate?site_id='+domain)).status).toBe(401);
  expect((await fetch(`${base}/api/v1/stats/aggregate?site_id=${domain}&site_id=other.test`,{headers:{authorization:`Bearer ${key.token}`}})).status).toBe(400);
 } finally {expect((await call(path+'/'+key.id,{method:'DELETE',headers:{origin:base!}})).status).toBe(200);}
 expect((await query('aggregate')).status).toBe(401);
});

integration('deployed Sites API uses scoped management keys and the same goals/properties as web settings',async()=>{
 const me=await(await call('/api/me')).json(),site=me.sites.find((s:any)=>s.id===siteId),path=`/api/teams/${site.teamId}/api-keys`;
 const headers={'content-type':'application/json',origin:base!};
 const created=await call(path,{method:'POST',headers,body:JSON.stringify({name:'Integration Sites API',kind:'sites',siteIds:[siteId],expiresAt:Date.now()+600000})});expect(created.status).toBe(200);const key=await created.json();
 const settings=await(await call(`/api/sites/${siteId}/settings`)).json();let goalId='';
 const request=(route:string,method='GET',body?:unknown)=>fetch(`${base}/api/v1/sites${route}`,{method,headers:{authorization:'Bearer '+key.token,...(body===undefined?{}:{'content-type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body)});
 try{
  const list=await request('');expect(list.status).toBe(200);expect(list.headers.get('cache-control')).toBe('no-store');expect(list.headers.get('x-ratelimit-limit')).toBe('600');expect((await list.json()).sites).toEqual([{domain,timezone:siteTimezone}]);
  expect((await request('','POST',{domain:'should-not-be-created.test'})).status).toBe(403);
  const read=await request('/'+domain);expect(read.status).toBe(200);expect((await read.json()).domain).toBe(domain);
  const input={site_id:domain,goal_type:'event',event_name:'Sites API fixture '+crypto.randomUUID(),custom_props:{plan:'pro'}};
  const first=await request('/goals','PUT',input);expect(first.status).toBe(200);goalId=(await first.json()).id;
  const again=await request('/goals','PUT',input);expect(again.status).toBe(200);expect((await again.json()).id).toBe(goalId);
  expect((await(await call(`/api/sites/${siteId}/goals`)).json()).find((g:any)=>g.id===goalId)).toMatchObject({kind:'event',value:input.event_name,customProps:{plan:'pro'}});
  const goals=await request('/goals?'+new URLSearchParams({site_id:domain,limit:'1'}));expect(goals.status).toBe(200);expect((await goals.json()).goals).toHaveLength(1);
  expect((await request('/custom-props','PUT',{site_id:domain,property:'plan'})).status).toBe(200);
  expect((await(await call(`/api/sites/${siteId}/settings/properties`)).json())).toContain('plan');
  expect((await request('/custom-props/plan','DELETE',{site_id:domain})).status).toBe(200);
  const props=await request('/custom-props?site_id='+encodeURIComponent(domain));expect(props.status).toBe(200);expect((await props.json()).custom_properties.some((p:any)=>p.property==='plan')).toBe(false);
  expect((await request('/custom-props','PUT',{site_id:domain,property:'plan'})).status).toBe(200);
  expect((await request('/'+domain,'PUT',{tracker_script_configuration:{outbound_links:true}})).status).toBe(422);
  expect((await request('/'+domain,'DELETE')).status).toBe(501);
  const invalid=await fetch(`${base}/api/v1/sites/goals`,{method:'PUT',headers:{authorization:'Bearer '+key.token,'content-type':'application/json'},body:'{'});expect(invalid.status).toBe(400);
 }finally{
  if(goalId)expect((await request('/goals/'+goalId,'DELETE',{site_id:domain})).status).toBe(200);
  expect((await call(`/api/sites/${siteId}/settings/preferences`,{method:'PUT',headers,body:JSON.stringify({hiddenProperties:settings.preferences.hiddenProperties})})).status).toBe(200);
  expect((await call(path+'/'+key.id,{method:'DELETE',headers})).status).toBe(200);
 }
 expect((await request('')).status).toBe(401);
});

integration('visitor modes, multi-tab pageviews and bot drops reach the real DuckDB correctly', async () => {
 const path=`/api/sites/${siteId}/settings/preferences`;
 const original=(await (await call(`/api/sites/${siteId}/settings`)).json()).preferences;
 const configure=(visitorIdentity:string)=>call(path,{method:'PUT',headers:{origin:base!,'content-type':'application/json'},body:JSON.stringify({visitorIdentity})});
 const qa=`identity-${crypto.randomUUID()}`,ids=[crypto.randomUUID(),crypto.randomUUID()];
 const ua='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
 const send=(group:string,id:string,agent=ua,referrer='')=>fetch(`${base}/api/event`,{method:'POST',headers:{'content-type':'application/json','user-agent':agent},body:JSON.stringify({n:'pageview',u:`https://${domain}/identity-qa`,d:domain,evumi_id:id,r:referrer,p:{qa,group}})});
 const report=async(group:string)=>(await(await call(`/api/sites/${siteId}/report`,{method:'POST',headers:{origin:base!,'content-type':'application/json'},body:JSON.stringify({report:'overview',start:Date.now()-60000,end:Date.now()+1000,filters:[{dimension:'prop:qa',operator:'is',values:[qa]},{dimension:'prop:group',operator:'is',values:[group]}]})})).json());
 try {
  expect((await configure('cookieless')).status).toBe(200);
  for(const id of ids)expect((await send('default',id!)).status).toBe(202);
  expect((await configure('browser')).status).toBe(200);
  for(const id of [ids[0],ids[0],ids[1]])expect((await send('browser',id!)).status).toBe(202);
  expect((await send('browser',ids[0]!,ua.replace('143.0.0.0','144.0.0.0'))).status).toBe(202);
  for(const agent of ['Googlebot/2.1 (+http://www.google.com/bot.html)','Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/129.0.0.0 Safari/537.36','Slackbot-LinkExpanding 1.0']){
   const dropped=await send('bots',ids[0]!,agent);expect(dropped.status).toBe(202);expect(dropped.headers.get('x-plausible-dropped')).toBe('1');
  }
  let actual:any;
  for(let i=0;i<50;i++){actual=await report('browser');if(actual.pageviews===4)break;await Bun.sleep(100);}
  expect(actual).toMatchObject({visitors:2,visits:2,pageviews:4});
  expect(await report('default')).toMatchObject({visitors:1,visits:1,pageviews:2});
  expect(await report('bots')).toMatchObject({visitors:0,visits:0,pageviews:0});
 }finally{expect((await configure(original.visitorIdentity)).status).toBe(200);}
},15000);
