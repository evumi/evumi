import {afterEach,expect,test} from 'bun:test';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AnalyticsStore} from './index';
import type {Receipt,ReportRequest} from '@evumi/shared';
const stores:AnalyticsStore[]=[],dirs:string[]=[];
afterEach(async()=>{for(const store of stores.splice(0))await store.close();for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
const at=Date.UTC(2026,9,1),scope={teamId:'page-team',siteId:'page-site',timezone:'UTC'},report:ReportRequest={...scope,start:at,end:at+86400000};
const query=(extra:object={})=>({site_id:'pages.test',date_range:['2026-10-01','2026-10-01'],metrics:['visitors','visits','pageviews','bounce_rate','visit_duration'],...extra});
async function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'evumi-page-bounce-'));dirs.push(dir);const store=await AnalyticsStore.open(join(dir,'db'));stores.push(store);
 const event=(visitor:string,path:string,seconds:number,siteId=scope.siteId):Receipt=>({id:crypto.randomUUID(),teamId:scope.teamId,siteId,sequence:String(seconds+1),receivedAt:at+seconds*1000,visitorId:visitor,previousVisitorId:'previous-'+visitor,name:'pageview',pathname:path,hostname:'pages.test',referrer:'',source:'',props:{},interactive:true,engagementTime:0,scrollDepth:null,trackerVersion:1,utmSource:'',utmMedium:'',utmCampaign:'',utmContent:'',utmTerm:'',browser:'Chrome',os:'Linux',device:'Desktop',country:'US',revenue:null});
 // a visits /target but did not enter there. b enters a matching page and continues. c bounces.
 await store.ingest({id:'bounce-fixture',teamId:scope.teamId,events:[event('a','/ignore',0),event('b','/important',0),event('c','/target',0),event('a','/target',60),event('b','/other',60),event('foreign','/target',0,'other-site')]});
 return {store,dir};
}
test('Page bounce filters count entrances without shrinking visitors, visits or pageviews in v1, v2 and dashboard',async()=>{
 const {store}=await fixture();const filters=[['is','event:page',['/target','/important']]];
 expect((await store.statsQuery(scope,query({filters}))).results[0]?.metrics).toEqual([3,3,3,50,40]);
 expect((await store.statsQuery(scope,query({filters,dimensions:['visit:browser']}))).results).toEqual([{dimensions:['Chrome'],metrics:[3,3,3,50,40]}]);
 const legacy:any=await store.statsV1(scope,'aggregate',{site_id:'pages.test',period:'day',date:'2026-10-01',metrics:'visitors,pageviews,bounce_rate,visit_duration',filters:'event:page==/target'});
 expect(legacy.results).toEqual({visitors:{value:2},pageviews:{value:2},bounce_rate:{value:100},visit_duration:{value:30}});
 const top=await store.overview({...report,filters:[{dimension:'page',operator:'is',values:['/target','/important']}]});
 expect(top).toMatchObject({visitors:3,visits:3,pageviews:3,bounceRate:50,visitDuration:40});expect(top.series[0]?.bounceRate).toBe(50);
 for(const f of [[['matches','event:page',['^/(target|important)$']]],[['is_not','event:page',['/ignore']]],[['and',[...filters,['is','visit:browser',['Chrome']]]]]])expect((await store.statsQuery(scope,query({filters:f}))).results[0]?.metrics[3]).toBe(50);
 expect((await store.statsQuery(scope,query({filters:[['is','event:page',['/TARGET'],{case_sensitive:false}]]}))).results[0]?.metrics).toEqual([2,2,2,100,30]);
 expect((await store.statsQuery(scope,query({filters:[['has_done',['is','event:page',['/target']]]]}))).results[0]?.metrics).toEqual([2,2,3,50,30]);
 expect((await store.statsQuery(scope,query({filters:[['is','event:page',['/other']]]}))).results[0]?.metrics).toEqual([1,1,1,0,60]);
});
test('Page rankings and Pages details calculate per-entry bounce rate, including pages with no entrances',async()=>{
 const {store}=await fixture();
 const stats=await store.statsQuery(scope,query({dimensions:['event:page'],metrics:['visitors','pageviews','bounce_rate']}));
 expect(stats.results.find(r=>r.dimensions[0]==='/target')?.metrics).toEqual([2,2,100]);
 expect(stats.results.find(r=>r.dimensions[0]==='/other')?.metrics).toEqual([1,1,0]);
 const details=await store.details(report,{kind:'pages'});
 expect(details.rows.find(r=>r.name==='/target')).toMatchObject({visitors:2,visits:2,pageviews:2,bounceRate:100});
 expect(details.rows.find(r=>r.name==='/other')?.bounceRate).toBe(0);
 const v1:any=await store.statsV1(scope,'breakdown',{site_id:'pages.test',period:'day',date:'2026-10-01',property:'event:page',metrics:'visitors,bounce_rate'});
 expect(v1.results.find((r:any)=>r.page==='/target')).toEqual({page:'/target',visitors:2,bounce_rate:100});
 const filtered=await store.details({...report,filters:[{dimension:'page',operator:'contains',values:['target']}]},{kind:'pages'});expect(filtered.rows).toHaveLength(1);expect(filtered.rows[0]?.bounceRate).toBe(100);
});
test('Imported page bounce rates merge entrance counts, preserving coverage gaps, missing metrics and zero entrances',async()=>{
 const {store,dir}=await fixture();
 const files={pages:'date,page,visitors,visits,pageviews\n2024-01-01,/target,10,12,20\n2024-01-01,/no-entry,3,3,3\n',entry_pages:'date,entry_page,visitors,entrances,bounces,visit_duration\n2024-01-01,/target,2,2,1,30\n'};
 const sources=Object.entries(files).map(([type,body])=>{const filename=`imported_${type}_20240101_20240101.csv`,path=join(dir,filename);writeFileSync(path,body);return {filename,path};});
 await store.stageImport({id:'pages-history',...scope,source:'plausible-csv'},sources);await store.publishImport(scope.teamId,scope.siteId,'pages-history');
 const opts={date_range:['2024-01-01','2026-10-01'],include:{imports:true},filters:[['is','event:page',['/target']]]};
 expect((await store.statsQuery(scope,query(opts))).results[0]?.metrics).toEqual([12,14,22,66.7,null]);
 const overview=await store.overview({...report,start:Date.UTC(2024,0,1),filters:[{dimension:'page',operator:'is',values:['/target']}]});expect(overview.bounceRate).toBeCloseTo(200/3);expect(overview.series.find(r=>r.date==='2024-01-01')?.bounceRate).toBe(50);
 const only=await store.statsQuery(scope,query({date_range:['2024-01-01','2024-01-01'],include:{imports:true},dimensions:['event:page'],metrics:['visitors','bounce_rate']}));expect(only.results).toEqual([{dimensions:['/target'],metrics:[10,50]},{dimensions:['/no-entry'],metrics:[3,0]}]);
 await store.revokeImport(scope.teamId,scope.siteId,'pages-history');
 await store.stageImport({id:'pages-only',...scope,source:'plausible-csv'},[sources[0]!]);await store.publishImport(scope.teamId,scope.siteId,'pages-only');
 const missing=await store.statsQuery(scope,query(opts));expect(missing.results[0]?.metrics[3]).toBeNull();expect((missing.meta.imports_coverage as any).unavailableMetrics).toContain('bounce_visits');
 expect((await store.overview({...report,start:Date.UTC(2024,0,1),filters:[{dimension:'page',operator:'is',values:['/target']}]})).bounceRate).toBeNull();
});
