import {afterEach,expect,test} from 'bun:test';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {AnalyticsStore} from './index';
import {statsV1Plan,statsV1Filters,statsV1Change,statsRange,type Receipt,type StatsV1Endpoint} from '@evumi/shared';
const scope={teamId:'legacy-team',siteId:'legacy-site',timezone:'UTC'},now=Date.UTC(2026,9,15,12),day=Date.UTC(2026,9,1),dirs:string[]=[],stores:AnalyticsStore[]=[];
afterEach(async()=>{for(const db of stores.splice(0))await db.close();for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
const goals=[{id:'goal',name:'Signup',kind:'event' as const,value:'Signup'}];
async function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'evumi-v1-'));dirs.push(dir);const db=await AnalyticsStore.open(dir);stores.push(db);
 const e=(v:string,name:string,second:number,extra:Partial<Receipt>={}):Receipt=>({id:crypto.randomUUID(),sequence:String(second+1),receivedAt:day+second*1000,siteId:scope.siteId,teamId:scope.teamId,visitorId:v,previousVisitorId:'prev-'+v,name,hostname:'legacy.test',pathname:'/',referrer:'',source:'',props:{},interactive:true,scrollDepth:null,engagementTime:0,trackerVersion:1,utmSource:'',utmMedium:'',utmCampaign:'',utmContent:'',utmTerm:'',browser:'Chrome',browserVersion:'141.0',os:'Windows',osVersion:'10',device:'Desktop',country:'US',revenue:null,...extra});
 await db.ingest({id:'legacy-fixture',teamId:scope.teamId,events:[
  e('a','pageview',0,{source:'Google',referrer:'https://www.google.com/',pathname:'/blog/a'}),e('a','Signup',3,{props:{method:'campaign|one'},pathname:'/blog/a'}),e('a','pageview',10,{pathname:'/checkout'}),
  e('b','pageview',0,{browser:'Firefox',browserVersion:'142.0',country:'DE'}),e('b','Signup',6,{props:{method:'mail'}}),e('c','pageview',0),
  e('d','pageview',86400,{utmCampaign:'launch'}),e('d','Signup',86410),
  e('before','pageview',0,{receivedAt:day-86400000}),e('secret','pageview',0,{siteId:'other-site'}),
  e('live','CustomOnly',0,{receivedAt:now-1000}),e('passive','engagement',0,{receivedAt:now,interactive:false}),e('stale','pageview',0,{receivedAt:now-301000})
 ]});return {db,query:(endpoint:StatsV1Endpoint,params:Record<string,string>={})=>db.statsV1(scope,endpoint,{site_id:'legacy.test',period:'day',date:'2026-10-01',...params},goals,now) as Promise<any>};
}
test('Legacy aggregate wire format, previous-period change and site isolation',async()=>{
 const {query}=await fixture();
 expect(await query('aggregate',{metrics:'visitors,pageviews,events,visits,bounce_rate,visit_duration',compare:'previous_period'})).toEqual({results:{visitors:{value:3,comparison_value:1,change:200},pageviews:{value:4,comparison_value:1,change:300},events:{value:6,comparison_value:1,change:500},visits:{value:3,comparison_value:1,change:200},bounce_rate:{value:33,comparison_value:100,change:-67},visit_duration:{value:5,comparison_value:0,change:100}}});
 expect(await query('aggregate',{metrics:'visitors,conversion_rate',filters:'event:goal==Signup'})).toEqual({results:{visitors:{value:2},conversion_rate:{value:66.7}}});
 expect(await query('aggregate',{date:'2000-01-01',metrics:'visitors,visit_duration'})).toEqual({results:{visitors:{value:0},visit_duration:{value:null}}});
 expect(statsV1Change('conversion_rate',33.3,66.7)).toBe(33.4);expect(statsV1Change('visitors',3,2)).toBe(-33);expect(statsV1Change('bounce_rate',0,5)).toBeNull();
});
test('Legacy string filters preserve escaped pipes, wildcard literals and reject malformed predicates',async()=>{
 const {query}=await fixture();
 expect((await query('aggregate',{filters:'event:goal==Signup;event:props:method==campaign\\|one'})).results.visitors.value).toBe(1);
 expect((await query('aggregate',{filters:'event:page==/blog/*'})).results.visitors.value).toBe(1);
 expect((await query('aggregate',{filters:'event:page!=/blog/*'})).results.visitors.value).toBe(3);
 expect((await query('aggregate',{filters:'visit:source==(Direct / None)'})).results.visitors.value).toBe(2);
 expect((await query('aggregate',{filters:'event:page==/blog/a|/checkout'})).results.visitors.value).toBe(1);
 expect((await query('aggregate',{filters:"event:page==' OR 1=1 --"})).results.visitors.value).toBe(0);
 expect(statsV1Filters('event:page==/literal.(a)/*')).toEqual([['matches','event:page',['^/literal\\.\\(a\\)/.*$']]]);
 for(const filters of ['garbage','visit:country==USA','visit:source!=Google|Bing','event:goal!=Signup','event:page==/a*|/b','visit:city==Paris','event:page==/;'])await expect(query('aggregate',{filters})).rejects.toThrow();
 await expect(query('aggregate',{filters:'event:goal==Signup|Missing'})).rejects.toThrow('not configured');
});
test('Legacy timeseries fills empty buckets and uses per-bucket goal denominators',async()=>{
 const {query}=await fixture();
 const hourly=await query('timeseries',{metrics:'visitors,visit_duration'});expect(hourly.results).toHaveLength(24);expect(hourly.results[0]).toEqual({date:'2026-10-01 00:00:00',visitors:3,visit_duration:5});expect(hourly.results[1]).toEqual({date:'2026-10-01 01:00:00',visitors:0,visit_duration:null});
 const daily=await query('timeseries',{period:'custom',date:'2026-10-01,2026-10-03',metrics:'visitors,conversion_rate',filters:'event:goal==Signup'});
 expect(daily.results).toEqual([{date:'2026-10-01',visitors:2,conversion_rate:66.7},{date:'2026-10-02',visitors:1,conversion_rate:100},{date:'2026-10-03',visitors:0,conversion_rate:0}]);
 expect((await query('timeseries',{period:'6mo',date:'2026-10-15'})).results).toHaveLength(6);
 expect((await query('timeseries',{interval:'date'})).results).toHaveLength(1);
});
test('Legacy breakdown shapes, version context, unknown exclusions, ordering and pagination',async()=>{
 const {query}=await fixture();
 expect((await query('breakdown',{property:'visit:source',limit:'1'})).results).toEqual([{source:'(Direct / None)',visitors:2}]);
 expect((await query('breakdown',{property:'visit:source',limit:'1',page:'2'})).results).toEqual([{source:'Google',visitors:1}]);
 expect((await query('breakdown',{property:'visit:browser_version'})).results).toEqual([{browser:'Chrome',browser_version:'141.0',visitors:2},{browser:'Firefox',browser_version:'142.0',visitors:1}]);
 expect((await query('breakdown',{property:'visit:utm_campaign'})).results).toEqual([]);
 expect((await query('breakdown',{property:'visit:country',metrics:'visitors,conversion_rate',filters:'event:goal==Signup'})).results).toEqual([{country:'DE',visitors:1,conversion_rate:100},{country:'US',visitors:1,conversion_rate:50}]);
 expect((await query('breakdown',{property:'event:props:method',filters:'event:goal==Signup',metrics:'visitors,conversion_rate'})).results).toEqual([{method:'campaign|one',visitors:1,conversion_rate:33.3},{method:'mail',visitors:1,conversion_rate:33.3}]);
 expect((await query('breakdown',{property:'visit:source',order_by:'[["visitors","asc"]]'})).results[0].source).toBe('Google');
 for(const params of [{property:'event:hostname'},{property:'visit:country',limit:'1001'},{property:'visit:country',page:'0'},{property:'event:goal',metrics:'visits'},{property:'event:page',metrics:'views_per_visit'}] as Record<string,string>[])await expect(query('breakdown',params)).rejects.toThrow();
});
test('Legacy calendar dates are inclusive and comparison days survive DST and partial months',()=>{
 const plan=(params:Record<string,string>,timezone='UTC')=>statsV1Plan('aggregate',{site_id:'legacy.test',...params},timezone,now);
 expect(plan({}).query.date_range).toEqual(['2026-09-15','2026-10-14']);
 expect(plan({period:'7d',date:'2026-01-01'}).query.date_range).toEqual(['2025-12-25','2025-12-31']);
 expect(plan({period:'6mo',date:'2026-01-31'}).query.date_range).toEqual(['2025-07-01','2025-12-31']);
 expect(plan({period:'month',compare:'previous_period'}).comparison?.date_range).toEqual(['2026-09-16','2026-09-30']);
 const dst=plan({period:'day',date:'2026-03-08',compare:'previous_period'},'America/New_York');
 expect(statsRange(dst.query.date_range,'America/New_York').end-statsRange(dst.query.date_range,'America/New_York').start).toBe(23*3600000);
 expect(dst.comparison?.date_range).toEqual(['2026-03-07','2026-03-07']);
 for(const params of [{period:'custom'},{period:'custom',date:'2026-02-30,2026-03-01'},{period:'custom',date:'2026-03-01,2026-02-01'},{period:'day',date:'yesterday'},{period:'unsupported'},{metrics:'visitors,visitors'},{metrics:'views_per_visit',filters:'event:page==/'},{metrics:'visits',filters:'event:goal==Signup'},{with_imported:'yes'},{compare:'x'}] as Record<string,string>[])expect(()=>plan(params)).toThrow();
});
test('Legacy realtime is a bare integer, excludes engagement and expires inactive visitors',async()=>{
 const {query,db}=await fixture();expect(await query('realtime')).toBe(1);
 expect(await db.statsV1(scope,'realtime',{site_id:'legacy.test'},goals,now+300000)).toBe(0);
});
test('Legacy imported aggregates and timeseries preserve missing metrics and warn on incompatible dimensions',async()=>{
 const {db,query}=await fixture(),filename='imported_visitors_20240101_20240101.csv',path=join(dirs.at(-1)!,filename);
 writeFileSync(path,'date,visitors,visits,pageviews,bounces,visit_duration\n2024-01-01,10,12,20,3,120\n');
 await db.stageImport({id:'v1-history',...scope,source:'plausible-csv'},[{filename,path}]);await db.publishImport(scope.teamId,scope.siteId,'v1-history');
 expect((await query('aggregate',{date:'2024-01-01',metrics:'visitors,events,visits,bounce_rate',with_imported:'true'})).results).toEqual({visitors:{value:10},events:{value:null},visits:{value:12},bounce_rate:{value:25}});
 const ts=await query('timeseries',{period:'custom',date:'2024-01-01,2024-01-02',metrics:'visitors,events',with_imported:'true'});expect(ts.results[0]).toEqual({date:'2024-01-01',visitors:10,events:null});expect(ts.results[1]).toEqual({date:'2024-01-02',visitors:0,events:0});
 const unsupported=await query('breakdown',{date:'2024-01-01',property:'visit:browser_version',with_imported:'true'});expect(unsupported.results).toEqual([]);expect(unsupported.warning).toBeString();
 await db.revokeImport(scope.teamId,scope.siteId,'v1-history');expect((await query('aggregate',{date:'2024-01-01',with_imported:'true'})).results.visitors.value).toBe(0);
});
