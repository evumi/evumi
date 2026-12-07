import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {AnalyticsStore} from './index';
import {validStatsQuery,statsRange,type Receipt} from '@evumi/shared';
const dirs:string[]=[],stores:AnalyticsStore[]=[];
afterEach(async()=>{for(const s of stores.splice(0))await s.close();for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true});});
const scope={teamId:'api-team',siteId:'api-site',timezone:'UTC'},at=Date.UTC(2026,9,1);
const goals=[{id:'signup',name:'Signup',kind:'event' as const,value:'Signup'},{id:'pro',name:'Pro signup',kind:'event' as const,value:'Signup',customProps:{plan:'pro'}}];
const request=(override:object={})=>({site_id:'api.test',date_range:['2026-10-01','2026-10-01'],metrics:['visitors','visits','pageviews','events','bounce_rate','visit_duration','views_per_visit'],...override});
async function fixture(){const dir=mkdtempSync(join(tmpdir(),'evumi-stats-'));dirs.push(dir);const db=await AnalyticsStore.open(dir);stores.push(db);
 const e=(visitor:string,name:string,second:number,extra:Partial<Receipt>={}):Receipt=>({id:crypto.randomUUID(),sequence:String(second+1),receivedAt:at+second*1000,siteId:scope.siteId,teamId:scope.teamId,visitorId:visitor,previousVisitorId:'previous-'+visitor,name,hostname:'api.test',pathname:'/landing',referrer:'https://www.google.com/search',source:'Google',props:{},interactive:true,scrollDepth:null,engagementTime:0,trackerVersion:1,utmSource:'',utmMedium:'',utmCampaign:'',utmContent:'',utmTerm:'',browser:'Chrome',os:'Windows',device:'Desktop',country:'US',revenue:null,...extra});
 await db.ingest({id:'api-fixture',teamId:scope.teamId,events:[e('a','pageview',0,{region:'California',regionCode:'US-CA',city:'San Francisco',cityGeonameId:5391959,browserVersion:'141.0',osVersion:'10'}),e('a','Signup',1,{props:{plan:'pro'}}),e('a','Purchase',2),e('b','pageview',0,{country:'DE',os:'Android',pathname:'/checkout'}),e('b','Signup',1,{country:'DE',os:'Android',pathname:'/checkout',props:{plan:'free'}}),e('c','pageview',0,{source:'',referrer:''}),e('private','pageview',0,{siteId:'private'}),e('a','engagement',3,{scrollDepth:90,engagementTime:5000,interactive:false})]});return db;
}
test('Stats v2 aggregates and multi-dimensional grouping use distinct visitors and sessions',async()=>{
 const db=await fixture();const total=await db.statsQuery(scope,request(),goals);
 expect(total.results).toEqual([{dimensions:[],metrics:[3,3,3,6,33.3,1,1]}]);
 const grouped=await db.statsQuery(scope,request({metrics:['visitors','pageviews','percentage'],dimensions:['visit:country','visit:os'],include:{total_rows:true},pagination:{limit:1,offset:0}}),goals);
 expect(grouped.results).toEqual([{dimensions:['US','Windows'],metrics:[2,2,66.7]}]);expect(grouped.meta.total_rows).toBe(2);
 const next=await db.statsQuery(scope,request({metrics:['visitors'],dimensions:['visit:country','visit:os'],pagination:{limit:1,offset:1}}),goals);expect(next.results[0]?.dimensions).toEqual(['DE','Android']);
 expect((await db.statsQuery({...scope,siteId:'private'},request({metrics:['visitors']}))).results[0]?.metrics).toEqual([1]);
});
test('Stats filters support boolean logic, RE2, case modifiers and separate behavior within a session',async()=>{
 const db=await fixture();const query=(filters:unknown)=>db.statsQuery(scope,request({metrics:['visitors'],filters}),goals);
 expect((await query([['or',[['is','visit:country',['de'],{case_sensitive:false}],['is','event:props:plan',['pro']]]]])).results[0]?.metrics).toEqual([2]);
 expect((await query([['matches','event:page',['^/check.*$']]])).results[0]?.metrics).toEqual([1]);
 expect((await query([['is','event:name',['Signup']],['is','event:name',['Purchase']]])).results[0]?.metrics).toEqual([0]);
 expect((await query([['has_done',['is','event:name',['Signup']]],['has_done',['is','event:name',['Purchase']]]])).results[0]?.metrics).toEqual([1]);
 expect((await query([['has_not_done',['is','event:name',['Signup']]]])).results[0]?.metrics).toEqual([1]);
 expect((await query([['is','event:page',["' OR 1=1 --"]]])).results[0]?.metrics).toEqual([0]);
 await expect(query([['matches','event:page',['(']]])).rejects.toThrow('Invalid regular expression');
});
test('Stats goal filtering and grouped conversion preserve property conditions and denominator',async()=>{
 const db=await fixture();const result=await db.statsQuery(scope,request({metrics:['visitors','events','conversion_rate','group_conversion_rate'],dimensions:['event:goal','visit:country'],filters:[['is','event:goal',['Pro signup']]],include:{total_rows:true}}),goals);
 expect(result.results).toEqual([{dimensions:['Pro signup','US'],metrics:[1,1,33.3,50]}]);expect(result.meta.total_rows).toBe(1);
 const properties=await db.statsQuery(scope,request({metrics:['visitors'],dimensions:['event:props:plan'],filters:[['is','event:name',['Signup']]]}));expect(properties.results.map(r=>r.dimensions[0]).sort()).toEqual(['free','pro']);
});
test('Stats time dimensions and labels are sparse, ordered and bounded',async()=>{
 const db=await fixture();const result=await db.statsQuery(scope,request({metrics:['visitors'],dimensions:['time:hour'],include:{time_labels:true,total_rows:true}}));
 expect(result.results).toEqual([{dimensions:['2026-10-01 00:00:00'],metrics:[3]}]);expect(result.meta.time_labels).toHaveLength(24);expect(result.meta.total_rows).toBe(1);
 await expect(db.statsQuery(scope,request({date_range:['2000-01-01','2026-10-01'],metrics:['visitors'],dimensions:['time:minute'],include:{time_labels:true}}))).rejects.toThrow('coarser');
 const empty=await db.statsQuery(scope,request({metrics:['visitors'],filters:[['is','visit:country',['FR']]],include:{total_rows:true}}));expect(empty.results[0]?.metrics).toEqual([0]);expect(empty.meta.total_rows).toBe(1);
});
test('Stats validation rejects malformed dimensions, missing required context and invalid dates',()=>{
 for(const change of [{dimensions:['drop table']},{metrics:['visitors);DROP']},{metrics:['percentage']},{metrics:['conversion_rate']},{metrics:['conversion_rate'],filters:[['not',['is','event:goal',['Signup']]]]},{metrics:['scroll_depth']},{metrics:['bounce_rate'],dimensions:['event:goal']},{include:{time_labels:true}},{pagination:{limit:10001}},{filters:[['is','time:day',['2026-01-01']]]},{filters:[['is','visit:country',['DE'],{case_sensitive:'false'}]]}])expect(()=>validStatsQuery(request(change))).toThrow();
 expect(statsRange(['2026-03-08','2026-03-08'],'America/New_York').end-statsRange(['2026-03-08','2026-03-08'],'America/New_York').start).toBe(23*3600000);
 expect(statsRange(['2026-11-01','2026-11-01'],'America/New_York').end-statsRange(['2026-11-01','2026-11-01'],'America/New_York').start).toBe(25*3600000);
 expect(()=>statsRange(['2026-02-30','2026-03-02'],'UTC')).toThrow();expect(()=>statsRange(['2026-01-01T00:00:00','2026-01-02T00:00:00'],'UTC')).toThrow();
});


test('Stats imported aggregates merge before sorting and keep optional metrics unavailable',async()=>{
 const db=await fixture(),dir=dirs.at(-1)!;
 const files={visitors:'date,visitors,visits,pageviews,bounces,visit_duration\n2024-01-01,25,30,50,7,540\n',sources:'date,source,utm_medium,utm_campaign,visitors,visits,pageviews,bounces,visit_duration\n2024-01-01,Google,,launch,10,12,20,3,180\n2024-01-01,Bing,,other,15,18,30,4,360\n'};
 const paths=Object.entries(files).map(([table,data])=>{const filename=`imported_${table}_20240101_20240101.csv`,path=join(dir,filename);writeFileSync(path,data);return {filename,path};});
 await db.stageImport({id:'stats-history',teamId:scope.teamId,siteId:scope.siteId,source:'plausible-csv',timezone:'UTC'},paths);await db.publishImport(scope.teamId,scope.siteId,'stats-history');
 const opts={date_range:['2024-01-01','2026-10-01'],include:{imports:true,total_rows:true}};
 const total=await db.statsQuery(scope,request(opts));expect(total.results[0]?.metrics).toEqual([28,33,53,null,24.2,16,1.61]);expect(total.meta.imports_included).toBe(true);
 const grouped=await db.statsQuery(scope,request({...opts,metrics:['visitors','percentage'],dimensions:['visit:source','visit:utm_campaign'],pagination:{limit:1,offset:0}}));expect(grouped.results[0]).toEqual({dimensions:['Bing','other'],metrics:[15,53.6]});expect(grouped.meta.total_rows).toBe(4);
 const filtered=await db.statsQuery(scope,request({...opts,metrics:['visitors','pageviews'],dimensions:['visit:utm_campaign'],filters:[['is','visit:source',['Google']]]}));expect(filtered.results).toEqual([{dimensions:['launch'],metrics:[10,20]},{dimensions:[''],metrics:[2,2]}]);
 const bad=await db.statsQuery(scope,request({...opts,metrics:['visitors'],dimensions:['event:page','visit:source']}));expect(bad.meta.imports_included).toBe(false);expect(bad.meta.imports_skip_reason).toBe('unsupported_query');
 expect((await db.statsQuery(scope,request({...opts,metrics:['visitors'],include:{imports:false}}))).results[0]?.metrics).toEqual([3]);
 await db.revokeImport(scope.teamId,scope.siteId,'stats-history');expect((await db.statsQuery(scope,request({...opts,metrics:['visitors']}))).results[0]?.metrics).toEqual([3]);
});
test('Stats handles scroll goals, duplicate goal display names, and nested conversion filters',async()=>{
 const db=await fixture(),scroll={id:'scroll',kind:'page' as const,name:'Deep read',value:'/landing',scrollThreshold:80};
 const result=await db.statsQuery(scope,request({metrics:['visitors','events','conversion_rate'],filters:[['is','event:goal',['Deep read']]]}),[scroll]);expect(result.results[0]?.metrics).toEqual([1,null,33.3]);
 const nested=await db.statsQuery(scope,request({metrics:['visitors','conversion_rate'],filters:[['and',[['is','event:goal',['Pro signup']],['is','visit:country',['US']]]]]}),goals);expect(nested.results[0]?.metrics).toEqual([1,50]);
 const duplicated=await db.statsQuery(scope,request({metrics:['visitors','events'],dimensions:['event:goal']}),[goals[0]!,{...goals[0]!,id:'another'}]);expect(duplicated.results[0]?.metrics).toEqual([2,2]);
 const percentages=await db.statsQuery(scope,request({metrics:['percentage','conversion_rate'],dimensions:['visit:country'],filters:[['is','event:goal',['Signup']]]}),goals);expect(percentages.results.map(r=>r.metrics)).toEqual([[50,33.3],[50,33.3]]);
});
test('Stats empty imports preserve missing metrics and geography identifiers come from normalized data',async()=>{
 const db=await fixture();
 const geo=await db.statsQuery(scope,request({metrics:['visitors'],dimensions:['visit:region','visit:city','visit:browser_version'],filters:[['is','visit:city',[5391959]]]}));expect(geo.results).toEqual([{dimensions:['US-CA',5391959,'141.0'],metrics:[1]}]);
 const filename='imported_visitors_20240101_20240101.csv',path=join(dirs.at(-1)!,filename);writeFileSync(path,'date,visitors\n');
 await db.stageImport({id:'empty-stats',teamId:scope.teamId,siteId:scope.siteId,source:'plausible-csv',timezone:'UTC'},[{filename,path}]);await db.publishImport(scope.teamId,scope.siteId,'empty-stats');
 const result=await db.statsQuery(scope,request({date_range:['2024-01-01','2024-01-01'],metrics:['visitors','visits','pageviews'],include:{imports:true}}));expect(result.results[0]?.metrics).toEqual([0,null,null]);
 expect(()=>validStatsQuery(request({metrics:['conversion_rate'],filters:[['is','event:name',['event:goal']]]}))).toThrow('requires a goal');
});


test('Stats relative presets match upstream calendar ranges and all starts at the first site event',async()=>{
 const now=Date.UTC(2026,4,15,12,30),range=(r:string)=>statsRange(r,'UTC',now);
 expect(range('7d')).toEqual({start:Date.UTC(2026,4,8),end:Date.UTC(2026,4,15)});
 expect(range('6mo')).toEqual({start:Date.UTC(2025,10,1),end:Date.UTC(2026,4,1)});
 expect(range('month')).toEqual({start:Date.UTC(2026,4,1),end:Date.UTC(2026,5,1)});
 expect(range('year')).toEqual({start:Date.UTC(2026,0,1),end:Date.UTC(2027,0,1)});
 expect(range('day')).toEqual({start:Date.UTC(2026,4,15),end:now+1});
 const db=await fixture();const all=await db.statsQuery(scope,request({metrics:['visitors'],date_range:'all'}),[],Date.UTC(2026,9,2));expect(all.query.date_range[0]).toBe('2026-10-01T00:00:00.000Z');expect(all.results[0]?.metrics).toEqual([3]);
});


test('Page engagement averages exclude sessions with no engagement report',async()=>{
 const db=await fixture();
 const result=await db.statsQuery(scope,request({metrics:['visitors','time_on_page','scroll_depth'],dimensions:['event:page']}));
 expect(result.results).toEqual([{dimensions:['/landing'],metrics:[2,5,90]},{dimensions:['/checkout'],metrics:[1,null,null]}]);
 const legacy=await db.statsV1(scope,'breakdown',{site_id:'api.test',period:'day',date:'2026-10-01',property:'event:page',metrics:'time_on_page'});
 expect(legacy).toEqual({results:[{page:'/landing',time_on_page:5},{page:'/checkout',time_on_page:null}]});
});

test('Stats skips session_meta, denominator and redundant count queries when not needed, and falls back when offset passes total',async()=>{
 const db=await fixture();
 const conn=(db as any).connection,origRead=conn.runAndReadAll.bind(conn);
 const queries:string[]=[];
 conn.runAndReadAll=(sql:string,...args:any[])=>{queries.push(sql);return origRead(sql,...args);};
 try {
  // Event-only dimensions + metrics without bounce_rate/visit_duration/conversion_rate: 1 SQL query, no session_meta, no sessions join, window total_rows.
  const pages=await db.statsQuery(scope,request({metrics:['visitors','pageviews'],dimensions:['event:page'],include:{total_rows:true},pagination:{limit:1,offset:0}}));
  expect(pages.results).toEqual([{dimensions:['/landing'],metrics:[2,2]}]);
  expect(pages.meta.total_rows).toBe(2);
  expect(queries).toHaveLength(1);
  expect(queries[0]).not.toContain('session_meta');
  expect(queries[0]).not.toContain('site_sessions');
  expect(queries[0]).toContain('count(*) OVER()');

  // Offset beyond the last row falls back cleanly to count query so total_rows stays accurate.
  queries.length=0;
  const pastEnd=await db.statsQuery(scope,request({metrics:['visitors'],dimensions:['event:page'],include:{total_rows:true},pagination:{limit:1,offset:5}}));
  expect(pastEnd.results).toEqual([]);
  expect(pastEnd.meta.total_rows).toBe(2);
  expect(queries).toHaveLength(2);

  // Visit dimension projects only needed scalar columns (never full event struct) and skips denominator when conversion_rate is absent.
  queries.length=0;
  const countries=await db.statsQuery(scope,request({metrics:['visitors'],dimensions:['visit:country'],include:{total_rows:true}}));
  expect(countries.results).toEqual([{dimensions:['US'],metrics:[2]},{dimensions:['DE'],metrics:[1]}]);
  expect(countries.meta.total_rows).toBe(2);
  expect(queries).toHaveLength(1);
  expect(queries[0]).toContain('arg_min(a.country,');
  expect(queries[0]).not.toContain('arg_min(a,');
 } finally { conn.runAndReadAll=origRead; }
});

test('Stats bounded session_meta resolves cross-day entry/exit pages and classifies google.com channel',async()=>{
 const db=await fixture();
 // Session starts 5 minutes before midnight on 2026-09-30 with google.com referrer and finishes on 2026-10-01.
 const e=(second:number,pathname:string,extra:Partial<Receipt>={}):Receipt=>({id:crypto.randomUUID(),sequence:String(100+second),receivedAt:at+second*1000,siteId:scope.siteId,teamId:scope.teamId,visitorId:'cross-day',previousVisitorId:'cross-day',name:'pageview',hostname:'api.test',pathname,referrer:'https://google.com/',source:'google.com',props:{},interactive:true,scrollDepth:null,engagementTime:0,trackerVersion:1,utmSource:'',utmMedium:'',utmCampaign:'',utmContent:'',utmTerm:'',browser:'Chrome',os:'Linux',device:'Desktop',country:'JP',revenue:null,...extra});
 await db.ingest({id:'cross-day-batch',teamId:scope.teamId,events:[e(-300,'/day1-entry'),e(60,'/day2-exit')]});
 const result=await db.statsQuery(scope,request({metrics:['visitors'],dimensions:['visit:entry_page','visit:exit_page','visit:channel'],filters:[['is','visit:country',['JP']]]}));
 expect(result.results).toEqual([{dimensions:['/day1-entry','/day2-exit','Organic Search'],metrics:[1]}]);
});
