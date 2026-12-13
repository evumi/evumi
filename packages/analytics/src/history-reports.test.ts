import { afterEach,expect,spyOn,test } from 'bun:test';
import type { DuckDBConnection } from '@duckdb/node-api';
import { mkdtempSync,writeFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnalyticsStore } from './index';
import { HistoryReports } from './history-reports';
import type { Receipt,ReportRequest } from '@evumi/shared';
const stores:AnalyticsStore[]=[],dirs:string[]=[];
afterEach(async()=>{for(const s of stores.splice(0))await s.close();for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true});});
const q:ReportRequest={teamId:'t',siteId:'s',timezone:'UTC',start:Date.UTC(2024,0,1),end:Date.UTC(2024,0,4)};
const counts='visitors,visits,pageviews,bounces,visit_duration';
async function setup(files:Record<string,string>,timezone='UTC',period='20240101_20240102') {
 const dir=mkdtempSync(join(tmpdir(),'evumi-history-'));dirs.push(dir);const store=await AnalyticsStore.open(join(dir,'db'));stores.push(store);
 const sources=Object.entries(files).map(([table,content])=>{const filename=`imported_${table}_${period}.csv`,path=join(dir,filename);writeFileSync(path,content);return {filename,path};});
 await store.stageImport({id:'history',teamId:q.teamId,siteId:q.siteId,source:'plausible-csv',timezone},sources);
 await store.publishImport(q.teamId,q.siteId,'history');
 return store;
}
function event(id:string,time:number,visitor='native',overrides:Partial<Receipt>={}):Receipt {
 return {id,sequence:String(time),receivedAt:time,teamId:q.teamId,siteId:q.siteId,visitorId:visitor,previousVisitorId:'previous-'+visitor,name:'pageview',hostname:'example.com',pathname:'/b',props:{},interactive:true,referrer:'',source:'Google',utmSource:'',utmMedium:'',utmCampaign:'',utmContent:'',utmTerm:'',browser:'Chrome',os:'macOS',device:'Desktop',country:'US',scrollDepth:null,engagementTime:0,revenue:null,trackerVersion:1,...overrides};
}
test('overview card matches native totals and trends without running any ranking queries',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'evumi-card-'));dirs.push(dir);
 const s=await AnalyticsStore.open(dir);stores.push(s);
 const t=Date.UTC(2024,0,3,12);
 await s.ingest({id:'card-native',teamId:q.teamId,events:[event('1',t),event('2',t+5000),event('3',t+6000,'other',{name:'Signup'})]});
 const connection=(s as unknown as {connection:DuckDBConnection}).connection;
 const reads=spyOn(connection,'runAndReadAll'),breakdowns=spyOn(HistoryReports.prototype,'breakdown');
 try {
   const full=await s.overview(q),fullReads=reads.mock.calls.length;
   expect(breakdowns).toHaveBeenCalledTimes(3);
   reads.mockClear();breakdowns.mockClear();
   const card=await s.overviewCard(q);
   const {pages,sources,eventNames,breakdownHistory,...expected}=full;
   expect(card).toEqual(expected);
   expect(card).toMatchObject({visitors:2,visits:2,pageviews:2,events:3});
   expect(breakdowns).not.toHaveBeenCalled();
   expect(reads.mock.calls.length).toBeLessThanOrEqual(fullReads-3);
   expect(Object.keys(card)).not.toContain('pages');
 } finally { reads.mockRestore();breakdowns.mockRestore(); }
});
test('overview card preserves imported weighted metrics, filters, daily fallback and DST without rankings',async()=>{
 const s=await setup({visitors:`date,${counts}\n2024-03-10,10,12,20,3,180\n2024-03-11,15,18,30,4,360\n`,sources:`date,source,${counts}\n2024-03-10,Google,4,5,8,1,20\n2024-03-11,Google,6,8,10,2,80\n`},'America/New_York','20240310_20240311');
 const dst={...q,timezone:'America/New_York',start:Date.parse('2024-03-10T05:00:00Z'),end:Date.parse('2024-03-12T04:00:00Z')};
 for(const scope of [dst,{...dst,interval:'hour' as const},{...dst,interval:'month' as const},{...dst,start:dst.start+1},{...dst,filters:[{dimension:'source' as const,operator:'is' as const,values:['Google']}]},{...dst,includeImported:false}]) {
   const {pages,sources,eventNames,breakdownHistory,...expected}=await s.overview(scope);
   const breakdowns=spyOn(HistoryReports.prototype,'breakdown');
   try { expect(await s.overviewCard(scope)).toEqual(expected);expect(breakdowns).not.toHaveBeenCalled(); }
   finally { breakdowns.mockRestore(); }
 }
 const hourly=await s.overviewCard({...dst,interval:'hour'});
 expect(hourly.visitors).toBe(25);expect(hourly.seriesInterval).toBe('day');
 expect(hourly.bounceRate).toBeCloseTo(700/30,8);
 expect(hourly.series.map(row=>row.date)).toEqual(['2024-03-10','2024-03-11']);
});
test('metric totals match overview semantics without trend or full-history queries',async()=>{
 const s=await setup({visitors:`date,${counts}\n2024-03-10,10,12,20,3,180\n2024-03-11,15,18,30,4,360\n`,sources:`date,source,${counts}\n2024-03-10,Google,4,5,8,1,20\n2024-03-11,Google,6,8,10,2,80\n`},'America/New_York','20240310_20240311');
 const dst={...q,timezone:'America/New_York',start:Date.parse('2024-03-10T05:00:00Z'),end:Date.parse('2024-03-12T04:00:00Z')};
 const connection=(s as unknown as {connection:DuckDBConnection}).connection;
 const reads=spyOn(connection,'runAndReadAll');
 try {
   for(const scope of [dst,{...dst,interval:'hour' as const},{...dst,interval:'minute' as const},{...dst,interval:'month' as const},{...dst,start:dst.start+1},{...dst,filters:[{dimension:'source' as const,operator:'is' as const,values:['Google']}]},{...dst,includeImported:false},{...dst,siteId:'other'},{...dst,timezone:'UTC'}]) {
     const {series,firstEvent,watermark,seriesInterval,...expected}=await s.overviewCard(scope);
     reads.mockClear();
     expect(await s.overviewTotals(scope)).toEqual(expected);
     expect(reads.mock.calls.length).toBeLessThanOrEqual(3);
     expect(reads.mock.calls.some(([sql])=>sql.includes('min(received_at)')||sql.includes('ORDER BY group_key'))).toBe(false);
   }
   expect(await s.overviewTotals({...dst,interval:'hour'})).toMatchObject({visitors:25,visits:30,pageviews:50,rawOnly:false,bounceRate:700/30,visitDuration:18});
   await s.revokeImport(q.teamId,q.siteId,'history');
   expect(await s.overviewTotals({...dst,interval:'hour'})).toMatchObject({visitors:0,visits:0,pageviews:0,rawOnly:true});
 } finally { reads.mockRestore(); }
});
test('a report reuses import metadata and calendar bounds across derived scopes only within that request',async()=>{
 const s=await setup({visitors:`date,${counts}\n2024-01-01,25,30,50,7,540\n`,sources:`date,source,${counts}\n2024-01-01,Google,25,30,50,7,540\n`});
 const connection=(s as unknown as {connection:DuckDBConnection}).connection;
 const reads=spyOn(connection,'runAndReadAll');
 try {
   const scopes=[q,{...q,interval:'hour' as const},{...q,start:Date.UTC(2024,0,3),interval:'hour' as const},{...q,includeImported:false,interval:'hour' as const}];
   for(const scope of scopes) {
     reads.mockClear();
     await s.overviewCard(scope);
     expect(reads.mock.calls.filter(([sql])=>sql.includes('SELECT m.id,m.source'))).toHaveLength(1);
     expect(reads.mock.calls.filter(([sql])=>sql.startsWith('WITH local AS')).length).toBeLessThanOrEqual(1);
     expect(reads.mock.calls.length).toBeLessThanOrEqual(5);
   }
   for(const run of [()=>s.breakdown({...q,interval:'hour'},'source'),()=>s.goals({...q,interval:'hour'},[{id:'signup',name:'Signup',kind:'event',value:'Signup'}])]) {
     reads.mockClear();
     await run();
     expect(reads.mock.calls.filter(([sql])=>sql.includes('SELECT m.id,m.source'))).toHaveLength(1);
     expect(reads.mock.calls.filter(([sql])=>sql.startsWith('WITH local AS'))).toHaveLength(1);
   }
 } finally { reads.mockRestore(); }
});
test('current visitors uses one native-only five-minute query with filters and tenant boundaries',async()=>{
 const s=await setup({visitors:`date,${counts}\n2024-01-01,100,120,200,30,1800\n`});
 const t=Date.UTC(2024,0,3,12),end=t+300000;
 await s.ingest({id:'current-native',teamId:q.teamId,events:[
   event('start',t,'a',{pathname:'/include'}),event('repeat',t+1,'a',{pathname:'/include'}),
   event('second',t+50,'b',{pathname:'/exclude',source:'Bing'}),
   event('old',t-1,'old'),event('end',end,'future'),
   event('foreign',t+100,'foreign',{siteId:'other'}),
   event('engagement',t+1000,'engaged',{name:'engagement',interactive:false}),
   event('signup',t+1500,'c',{name:'Signup'}),
 ]});
 const connection=(s as unknown as {connection:DuckDBConnection}).connection;
 const reads=spyOn(connection,'runAndReadAll');
 try {
   expect(await s.currentVisitors({...q,start:0,end,includeImported:true})).toEqual({currentVisitors:3});
   expect(reads).toHaveBeenCalledTimes(1);
 } finally { reads.mockRestore(); }
 expect(await s.currentVisitors({...q,end,filters:[{dimension:'source',operator:'is',values:['Google']}]})).toEqual({currentVisitors:2});
 expect(await s.currentVisitors({...q,end,filters:[{dimension:'page',operator:'is',values:['/include']}]})).toEqual({currentVisitors:1});
 expect(await s.currentVisitors({...q,end,goalDefinitions:[{id:'signup',kind:'event',name:'Signup',value:'Signup'}],filters:[{dimension:'goal',operator:'is',values:['signup']}]})).toEqual({currentVisitors:1});
 expect(await s.currentVisitors({...q,end,teamId:'another'})).toEqual({currentVisitors:0});
 expect(await s.currentVisitors({...q,end,siteId:'missing'})).toEqual({currentVisitors:0});
});
test('overview and daily/monthly series merge weighted counts; toggle/revoke and isolation use the same engine',async()=>{
 const s=await setup({visitors:`date,${counts}\n2024-01-01,10,12,20,3,180\n2024-01-02,15,18,30,4,360\n`});
 const t=Date.UTC(2024,0,3,12);await s.ingest({id:'native',teamId:q.teamId,events:[event('1',t),event('2',t+5000)]});
 const r=await s.overview(q);expect(r).toMatchObject({visitors:26,visits:31,pageviews:52,events:null,rawOnly:false,firstEvent:q.start});expect(r.bounceRate).toBeCloseTo(700/31,8);expect(r.visitDuration).toBeCloseTo(545/31,8);
 expect(r.series.map(d=>d.pageviews)).toEqual([20,30,2]);expect(r.history?.included).toHaveLength(1);
 const month=await s.overview({...q,interval:'month'});expect(month.series).toHaveLength(1);expect(month.series[0]?.bounceRate).toBeCloseTo(700/31,8);
 expect((await s.overview({...q,includeImported:false})).pageviews).toBe(2);
 expect((await s.overview({...q,siteId:'other'})).pageviews).toBe(0);expect((await s.overview({...q,teamId:'other'})).pageviews).toBe(0);
 await s.revokeImport(q.teamId,q.siteId,'history');expect((await s.overview(q)).pageviews).toBe(2);
});
test('ranking adds native and imported groups before sorting, searching, and pagination',async()=>{
 const s=await setup({visitors:`date,${counts}\n2024-01-01,25,30,50,7,540\n`,pages:'date,hostname,page,visitors,pageviews,visits\n2024-01-01,example.com,/a,10,20,12\n2024-01-01,example.com,/b,9,18,10\n'});
 const t=Date.UTC(2024,0,3,12);await s.ingest({id:'native',teamId:q.teamId,events:Array.from({length:5},(_,i)=>event('p'+i,t+i,'visitor'+i))});
 const r=await s.breakdown(q,'page',1);expect(r.rows[0]).toMatchObject({name:'/b',visitors:14,pageviews:23});expect(r.hasMore).toBe(true);expect(r.totalVisitors).toBe(30);
 expect((await s.breakdown(q,'page',1,'',1)).rows[0]?.name).toBe('/a');expect((await s.breakdown(q,'page',9,'/a')).rows).toHaveLength(1);
 expect((await s.breakdown(q,'page',9,"' OR 1=1 --")).rows).toHaveLength(0);
});
test('only compatible dimensions combine; unsupported combinations and absent datasets explain exclusions',async()=>{
 const s=await setup({visitors:`date,${counts}\n2024-01-01,25,30,50,7,540\n`,sources:`date,source,utm_medium,utm_campaign,${counts}\n2024-01-01,Google,,launch,10,12,20,3,180\n2024-01-02,Bing,,other,15,18,30,4,360\n`});
 const filtered={...q,filters:[{dimension:'source' as const,operator:'is' as const,values:['Google']}]};
 expect((await s.overview(filtered)).visitors).toBe(10);expect((await s.breakdown(filtered,'utm_campaign',9)).rows[0]?.name).toBe('launch');
 const bad=await s.overview({...filtered,filters:[...filtered.filters,{dimension:'page',operator:'is',values:['/']}]});expect(bad.visitors).toBe(0);expect(bad.history?.excluded[0]?.reason).toBe('unsupported_filters');
 const pages=await s.breakdown(q,'page',9);expect(pages.rows).toHaveLength(0);expect(pages.totalVisitors).toBeNull();expect(pages.history?.excluded[0]?.reason).toBe('dataset_missing');
 const channel=await s.breakdown(q,'channel',9);expect(channel.rows[0]).toMatchObject({name:'Organic Search',visitors:25});
});
test('partial calendar days and intraday charts never prorate daily aggregates, including DST',async()=>{
 const s=await setup({visitors:`date,${counts}\n2024-03-10,10,12,20,3,180\n2024-03-11,15,18,30,4,360\n`},'America/New_York','20240310_20240311');
 const dst={...q,timezone:'America/New_York',start:Date.parse('2024-03-10T05:00:00Z'),end:Date.parse('2024-03-12T04:00:00Z')};
 expect((await s.overview(dst)).visitors).toBe(25);
 const partial=await s.overview({...dst,start:dst.start+1});expect(partial.visitors).toBe(15);expect(partial.history?.included[0]?.start).toBe(Date.parse('2024-03-11T04:00:00Z'));expect(partial.history?.excluded[0]?.reason).toBe('partial_day');
 const hour=await s.overview({...dst,interval:'hour'});expect(hour.visitors).toBe(25);expect(hour.seriesInterval).toBe('day');expect(hour.series.map(p=>p.date)).toEqual(['2024-03-10','2024-03-11']);
 const partialHour=await s.overview({...dst,end:dst.start+3600000,interval:'hour'});expect(partialHour.visitors).toBe(0);expect(partialHour.seriesInterval).toBeUndefined();
 const mismatch=await s.overview({...dst,timezone:'UTC'});expect(mismatch.visitors).toBe(0);expect(mismatch.history?.excluded[0]?.reason).toBe('timezone_mismatch');
});
test('missing optional metrics and unsafe integer counts remain unavailable, including empty source days',async()=>{
 const s=await setup({visitors:'date,visitors\n2024-01-01,18446744073709551615\n2024-01-02,1\n'});
 const r=await s.overview(q);expect(r.visitors).toBeNull();expect(r.pageviews).toBeNull();expect(r.visits).toBeNull();expect(r.history?.unavailableMetrics).toContain('visitors');expect(r.series[0]?.visitors).toBeNull();expect(r.series[1]?.visitors).toBe(1);
 const empty=await setup({visitors:'date,visitors\n'});const e=await empty.overview(q);expect(e.visitors).toBe(0);expect(e.pageviews).toBeNull();expect(e.series.every(d=>d.pageviews===null)).toBe(true);
});
test('goals merge exact page/event counts and refuse a conversion denominator with different coverage',async()=>{
 const s=await setup({visitors:`date,${counts}\n2024-01-01,100,110,200,10,400\n`,custom_events:'date,name,visitors,events\n2024-01-01,Signup,10,12\n',pages:'date,page,visitors,pageviews\n2024-01-01,/pricing,20,25\n'});
 const goals=[{id:'signup',kind:'event' as const,name:'Signup',value:'Signup'},{id:'pricing',kind:'page' as const,name:'Pricing',value:'/pricing'}];
 const r=await s.goals(q,goals);expect(r[0]).toMatchObject({visitors:10,events:12,rate:10});expect(r[1]).toMatchObject({visitors:20,events:25,rate:20});
 const filtered=await s.overview({...q,goalDefinitions:goals,filters:[{dimension:'goal',operator:'is',values:['signup']}]});expect(filtered.visitors).toBe(10);expect(filtered.history?.included).toHaveLength(1);
 const only=await setup({custom_events:'date,name,visitors,events\n2024-01-01,Signup,10,12\n'});const noTotal=await only.goals(q,goals);expect(noTotal[0]?.rate).toBeNull();expect(noTotal[0]?.history?.denominatorUnavailable).toBe(true);
});
test('imported special event properties require an explicit matching event, never arbitrary property joins',async()=>{
 const s=await setup({custom_events:'date,name,link_url,visitors,events\n2024-01-01,Outbound Link: Click,https://example.com,10,12\n'});
 const query={...q,filters:[{dimension:'event' as const,operator:'is' as const,values:['Outbound Link: Click']}]};
 const rows=await s.breakdown(query,'prop:url',9);expect(rows.rows[0]).toMatchObject({name:'https://example.com',visitors:10,events:12});
 expect((await s.breakdown(q,'prop:url',9)).history?.excluded[0]?.reason).toBe('unsupported_filters');
 expect((await s.breakdown(query,'prop:plan',9)).history?.excluded[0]?.reason).toBe('unsupported_dimension');
});

test('missing dimensions and numeric city identifiers are not mixed with native display names',async()=>{
 const s=await setup({sources:`date,source,${counts}\n2024-01-01,Google,10,12,20,3,180\n`,locations:`date,country,region,city,${counts}\n2024-01-01,US,US-CA,5391959,10,12,20,3,180\n`});
 expect((await s.breakdown(q,'channel',9)).history?.excluded.some(x=>x.reason==='dimension_missing')).toBe(true);
 expect((await s.breakdown(q,'city',9)).history?.excluded.every(x=>x.reason==='city_identifier')).toBe(true);
 expect((await s.breakdown(q,'country',9)).rows[0]).toMatchObject({name:'US',visitors:10});
});

test('event goals retain the existing native pageview semantics',async()=>{
 const s=await setup({visitors:`date,${counts}\n2024-01-01,10,12,20,3,180\n`});
 const at=Date.UTC(2024,0,3,12);await s.ingest({id:'pageview-goal',teamId:q.teamId,events:[event('pv',at)]});
 const r=await s.goals({...q,start:Date.UTC(2024,0,3)},[{id:'pv',name:'All pageviews',kind:'event',value:'pageview'}]);expect(r[0]).toMatchObject({visitors:1,events:1,rate:100});
});

import { goalToFunnelStep, validFunnel, type GoalDefinition } from '@evumi/shared';
test('goal predicates deduplicate raw visitors, preserve property keys and scroll boundaries, filters and templates agree',async()=>{
 const s=await setup({visitors:`date,${counts}\n2024-01-01,100,110,200,10,400\n`,pages:'date,page,visitors,pageviews\n2024-01-01,/docs/a,20,25\n2024-01-01,/docs/b,20,25\n'});
 const t=Date.UTC(2024,0,3,12),goals:GoalDefinition[]=[
  {id:'all',kind:'event',name:'All purchases',value:'Purchase'},
  {id:'pro',kind:'event',name:'Pro purchases',value:'Purchase',customProps:{plan:'pro','a/~"':"x' OR 1=1 --"}},
  {id:'docs',kind:'page',name:'Read docs',value:'/docs/*'},
  {id:'scroll',kind:'page',name:'Read deeply',value:'/docs/**',scrollThreshold:90},
  {id:'zero',kind:'page',name:'Zero threshold',value:'/docs/*',scrollThreshold:0},
 ];
 await s.ingest({id:'rich-goals',teamId:q.teamId,events:[
  event('a',t,'a',{pathname:'/docs/a'}),event('b',t+1,'a',{pathname:'/docs/nested/b'}),
  event('c',t+2,'a',{name:'Purchase',props:{plan:'pro','a/~"':"x' OR 1=1 --"}}),
  event('low',t+3,'a',{name:'engagement',pathname:'/docs/a',scrollDepth:89,interactive:false}),
  event('high',t+4,'a',{name:'engagement',pathname:'/docs/a',scrollDepth:90,interactive:false}),
  event('high2',t+5,'a',{name:'engagement',pathname:'/docs/a',scrollDepth:100,interactive:false}),
  event('d',t,'b',{pathname:'/docs/c'}),event('e',t+2,'b',{name:'Purchase',props:{plan:'free'}}),
  event('f',t+3,'b',{name:'engagement',pathname:'/docs/c',scrollDepth:0,interactive:false}),
  event('g',t,'c',{pathname:'/docs-not-a-child'}),event('h',t+3,'c',{name:'Purchase',props:{plan:''}}),
  event('foreign',t,'x',{siteId:'other',name:'Purchase',props:{plan:'pro','a/~"':"x' OR 1=1 --"}}),
 ]});
 const native={...q,start:Date.UTC(2024,0,3)};
 const report=await s.goals(native,goals);expect(report.map(g=>[g.visitors,g.events])).toEqual([[3,3],[1,1],[2,3],[1,null],[2,null]]);
 expect(report[1]?.rate).toBeCloseTo(100/3,5);
 for(const g of goals) {
   const filtered=await s.overview({...native,goalDefinitions:goals,filters:[{dimension:'goal',operator:'is',values:[g.id]}]});
   expect(filtered.visitors).toBe(report.find(r=>r.id===g.id)!.visitors);
 }
 const scrollQuery={...native,goalDefinitions:goals,filters:[{dimension:'goal' as const,operator:'is' as const,values:['scroll']}]};
 expect((await s.breakdown(scrollQuery,'page',9)).rows).toMatchObject([{name:'/docs/a',visitors:1}]);
 expect((await s.breakdown(scrollQuery,'event',9)).rows).toEqual([]);
 const funnel=validFunnel({mode:'strict',counting:'sessions',windowMinutes:0,steps:[goalToFunnelStep(goals[1]!),goalToFunnelStep(goals[3]!)]});
 expect((await s.funnel(native,funnel)).steps.map(step=>step.count)).toEqual([1,1]);
 const history=(await s.goals(q,goals)).find(g=>g.id==='docs')!;
 expect(history.visitors).toBe(2);expect(history.rate).toBeNull();expect(history.history?.excluded.every(x=>x.reason==='unsupported_filters')).toBe(true);
 expect(history.history?.denominatorUnavailable).toBe(true);
 await expect(s.overview({...native,goalDefinitions:goals,filters:[{dimension:'goal',operator:'is',values:['missing']}]})).rejects.toThrow('missing its rule');
});

test('batchSummaries and teamRollup match per-site results across native and imported sites', async () => {
 const s = await setup({ visitors: `date,${counts}\n2024-01-01,10,12,20,3,180\n` });
 const t1 = Date.UTC(2024, 0, 3, 12);
 await s.ingest({
  id: 'multi-site-rollup',
  teamId: q.teamId,
  events: [
   event('s1-a', t1, 'v1', { siteId: q.siteId }),
   event('s2-a', t1, 'v2', { siteId: 'site-2', pathname: '/home' }),
   event('s2-b', t1 + 5000, 'v2', { siteId: 'site-2', pathname: '/pricing' }),
   event('s2-c', t1 + 6000, 'v3', { siteId: 'site-2', pathname: '/home' }),
  ],
 });
 const summaries = await s.batchSummaries(q.teamId, [q.siteId, 'site-2', 'site-empty'], t1 + 60_000);
 expect(summaries[q.siteId]).toEqual(await s.summary({ ...q, siteId: q.siteId, end: t1 + 60_000 }));
 expect(summaries['site-2']).toEqual(await s.summary({ ...q, siteId: 'site-2', end: t1 + 60_000 }));
 expect(summaries['site-empty']?.visitors).toBe(0);

 const { cards, errors } = await s.teamRollup({
  teamId: q.teamId,
  siteIds: [q.siteId, 'site-2', 'site-empty'],
  start: q.start,
  end: q.end,
  interval: 'day',
  timezone: 'UTC',
  includeImported: true,
 });
 expect(errors).toEqual({});
 expect(cards[q.siteId]).toEqual(await s.overviewCard({ ...q, siteId: q.siteId, interval: 'day' }));
 expect(cards['site-2']).toEqual(await s.overviewCard({ ...q, siteId: 'site-2', interval: 'day' }));
 expect(cards['site-empty']?.visitors).toBe(0);
 expect(cards['site-empty']?.firstEvent).toBeNull();

 const t2 = t1 + 120_000;
 await s.ingest({
  id: 'rev-update',
  teamId: q.teamId,
  events: [event('s2-rev', t2, 'v4', { siteId: 'site-2', name: 'Purchase', revenue: { amount: '19.50', currency: 'USD' } })],
 });
 const afterIngest = await s.overviewCard({ ...q, siteId: 'site-2', interval: 'day' });
 expect(afterIngest.watermark).toBe(t2);
 expect(afterIngest.revenue).toEqual([{ currency: 'USD', total: 19.5, conversions: 1, average: 19.5 }]);

 await s.deleteSiteData(q.teamId, 'site-2');
 const afterDelete = await s.overviewCard({ ...q, siteId: 'site-2', interval: 'day' });
 expect(afterDelete.firstEvent).toBeNull();
 expect(afterDelete.watermark).toBeNull();
 expect(afterDelete.visitors).toBe(0);
});

test('empty goals list short-circuits without touching DuckDB', async () => {
 const dir = mkdtempSync(join(tmpdir(), 'evumi-empty-goals-'));
 dirs.push(dir);
 const s = await AnalyticsStore.open(dir);
 stores.push(s);
 const connection = (s as unknown as { connection: DuckDBConnection }).connection;
 const reads = spyOn(connection, 'runAndReadAll');
 try {
  expect(await s.goals(q, [])).toEqual([]);
  expect(reads).not.toHaveBeenCalled();
 } finally {
  reads.mockRestore();
 }
});

test('teamRollup isolates a failing imported site and preserves healthy native site data', async () => {
 const s = await setup({ visitors: `date,${counts}\n2024-01-01,10,12,20,3,180\n` });
 const t1 = Date.UTC(2024, 0, 3, 12);
 await s.ingest({
  id: 'native-healthy-site',
  teamId: q.teamId,
  events: [
   event('nat-1', t1, 'v-nat-1', { siteId: 'site-native', pathname: '/' }),
   event('nat-2', t1 + 5000, 'v-nat-2', { siteId: 'site-native', pathname: '/docs' }),
  ],
 });
 // Inject a failure exclusively when HistoryReports.overviewCard() runs for the imported site.
 const reportsSpy = spyOn(s as unknown as { reports: (...args: unknown[]) => unknown }, 'reports').mockImplementation((...args: unknown[]) => {
  const req = args[1] as { siteId: string };
  if (req.siteId === q.siteId) {
   return { overviewCard: async () => { throw new Error('Imported partition unreadable'); } };
  }
  throw new Error(`Unexpected HistoryReports fallback for ${req.siteId}`);
 });
 try {
  const { cards, errors } = await s.teamRollup({
   teamId: q.teamId,
   siteIds: [q.siteId, 'site-native'],
   start: q.start,
   end: q.end,
   interval: 'day',
   timezone: 'UTC',
   includeImported: true,
  });
  expect(cards['site-native']?.visitors).toBe(2);
  expect(cards['site-native']?.pageviews).toBe(2);
  expect(cards[q.siteId]).toBeNull();
  expect(errors[q.siteId]).toBe('Imported partition unreadable');
  expect(errors['site-native']).toBeUndefined();
 } finally {
  reportsSpy.mockRestore();
 }
});

test('siteFacts cache is not corrupted by deduplicated retry receipts with shifted timestamps', async () => {
 const dir = mkdtempSync(join(tmpdir(), 'evumi-sitefacts-dedup-'));
 dirs.push(dir);
 const s = await AnalyticsStore.open(dir);
 stores.push(s);
 const t0 = Date.UTC(2024, 0, 3, 12, 0, 0);
 await s.ingest({
  id: 'batch-1',
  teamId: q.teamId,
  events: [event('rcpt-dup', t0, 'v1', { siteId: 'site-dedup' })],
 });
 // Prime siteFacts cache via overviewCard
 const initial = await s.overviewCard({ ...q, siteId: 'site-dedup', interval: 'day' });
 expect(initial.firstEvent).toBe(t0);
 expect(initial.watermark).toBe(t0);

 // Retried receipt within ±receiptWindow with a later timestamp and revenue must be dropped by dedup
 // and must NOT advance cached watermark or set hasRevenue.
 const res = await s.ingest({
  id: 'batch-2-retry',
  teamId: q.teamId,
  events: [event('rcpt-dup', t0 + 120_000, 'v1', { siteId: 'site-dedup', revenue: { amount: '99.00', currency: 'USD' } })],
 });
 expect(res.written).toBe(0);
 const afterRetry = await s.overviewCard({ ...q, siteId: 'site-dedup', interval: 'day' });
 expect(afterRetry.firstEvent).toBe(t0);
 expect(afterRetry.watermark).toBe(t0);
 expect(afterRetry.revenue).toBeUndefined();
});
