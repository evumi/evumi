import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnalyticsStore } from './index';
import type { Receipt, ReportRequest } from '@evumi/shared';
let store: AnalyticsStore | undefined, dir: string;
afterEach(async()=>{await store?.close();store=undefined;if(dir)rmSync(dir,{recursive:true,force:true});});
const start=Date.UTC(2026,0,1),q:ReportRequest={teamId:'team',siteId:'site',timezone:'UTC',start,end:start+86400000};
async function setup(){
 dir=mkdtempSync(join(tmpdir(),'evumi-repair-'));store=await AnalyticsStore.open(dir);
 const event:Receipt={id:'one',sequence:'1',receivedAt:start+1000,siteId:'site',teamId:'team',visitorId:'v',previousVisitorId:'v',hostname:'site.test',pathname:'/',name:'pageview',props:{},interactive:true,referrer:'',source:'',utmSource:'',utmMedium:'',utmCampaign:'',utmTerm:'',utmContent:'',browser:'',os:'iOS',device:'Mobile',country:'',scrollDepth:null,engagementTime:0,revenue:null,trackerVersion:1};
 await store.ingest({id:'initial',teamId:'team',events:[event,{...event,id:'two',sequence:'2',receivedAt:start+2000,name:'Signup'},{...event,id:'other',sequence:'3',siteId:'private'}]});
 const session=(await store.details(q,{kind:'sessions'})).rows[0]!;
 return {event,session,repair:{id:'ce-evidence',sessions:[{sessionId:session.id,country:'SG',mobileApp:true,anchors:[{id:'one',time:start+1000,name:'pageview',pathname:'/'}]}]}};
}
test('evidence-based missing dimensions are atomic, idempotent and preserve visits/events/funnels',async()=>{
 const {event,repair}=await setup(),s=store!;
 const before=await s.overview(q);
 expect(await s.repairDimensions(q,repair)).toMatchObject({applied:false,countryEvents:2,browserEvents:2});
 expect((await s.breakdown(q,'country')).rows[0]?.name).toBe('');
 expect(await s.repairDimensions(q,{...repair,apply:true})).toMatchObject({applied:true,sessions:1});
 expect(await s.repairDimensions(q,{...repair,apply:true})).toMatchObject({alreadyApplied:true});
 expect((await s.breakdown(q,'country')).rows[0]?.name).toBe('SG');
 expect((await s.breakdown(q,'browser')).rows[0]?.name).toBe('Mobile App');
 expect(await s.overview(q)).toMatchObject({visitors:before.visitors,visits:before.visits,events:before.events,pageviews:before.pageviews});
 expect((await s.breakdown({...q,siteId:'private'},'country')).rows[0]?.name).toBe('');
 await s.ingest({id:'later',teamId:'team',events:[{...event,id:'later',sequence:'4',receivedAt:start+3000}]});
 expect((await s.breakdown(q,'country')).rows).toHaveLength(1);
 expect((await s.breakdown(q,'country')).rows[0]?.events).toBe(3);
 await s.close();store=await AnalyticsStore.open(dir);
 expect(await store.repairDimensions(q,{...repair,apply:true})).toMatchObject({alreadyApplied:true});
});
test('repairs reject wrong site, changed anchors and conflicting known dimensions without partial writes',async()=>{
 const {repair}=await setup(),s=store!;
 await expect(s.repairDimensions({...q,siteId:'private'},repair)).rejects.toThrow('not found');
 const wrong=structuredClone(repair);wrong.sessions[0]!.anchors[0]!.time++;
 await expect(s.repairDimensions(q,{...wrong,apply:true})).rejects.toThrow('anchor');
 expect((await s.breakdown(q,'country')).rows[0]?.name).toBe('');
 await s.repairDimensions(q,{...repair,apply:true});
 const conflict=structuredClone(repair);conflict.id='different';conflict.sessions[0]!.country='US';
 await expect(s.repairDimensions(q,{...conflict,apply:true})).rejects.toThrow('overwrite');
 await expect(s.repairDimensions(q,{...conflict,id:repair.id,apply:true})).rejects.toThrow('different evidence');
 expect((await s.breakdown(q,'country')).rows[0]?.name).toBe('SG');
});
