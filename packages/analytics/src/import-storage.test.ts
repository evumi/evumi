import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnalyticsStore } from './index';
import type { ImportSpec } from '@evumi/imports';
import type { Receipt } from '@evumi/shared';

const dirs:string[] = [], stores:AnalyticsStore[] = [];
afterEach(async()=>{ for(const db of stores.splice(0)) await db.close(); for(const dir of dirs.splice(0)) rmSync(dir,{recursive:true,force:true}); });
const spec: ImportSpec = {id:'run-a',teamId:'team-a',siteId:'site-a',source:'plausible-csv',timezone:'UTC'};
const report = {dataset:'imported_visitors' as const,startDate:'2024-01-01',endDate:'2024-01-31',timezone:'UTC'};
const filename = 'imported_visitors_20240101_20240131.csv';
const csv = 'date,visitors,visits,pageviews,bounces,visit_duration\n2024-01-01,10,12,20,3,180\n2024-01-02,15,18,30,4,360\n';
async function setup() {
  const dir = mkdtempSync(join(tmpdir(),'evumi-import-db-')); dirs.push(dir);
  const db = await AnalyticsStore.open(join(dir,'db'),{maxAttached:1}); stores.push(db);
  const source = (content=csv,name=filename) => { const path=join(dir,name); writeFileSync(path,content); return {path,filename:name}; };
  return {db,dir,source};
}
const native = (time:number):Receipt=>({id:crypto.randomUUID(),sequence:'1',teamId:spec.teamId,siteId:spec.siteId,receivedAt:time,visitorId:'a',previousVisitorId:'b',name:'pageview',hostname:'example.com',pathname:'/',props:{},interactive:true,referrer:'',source:'',utmSource:'',utmMedium:'',utmCampaign:'',utmContent:'',utmTerm:'',browser:'',os:'',device:'',country:'',scrollDepth:null,engagementTime:0,revenue:null,trackerVersion:1});

test('stage is invisible, publish is atomic/idempotent, restart persists and revoke preserves native data', async()=>{
  const {db,dir,source} = await setup();
  const staged = await db.stageImport(spec,[source()]); expect(staged.state).toBe('ready');
  expect((await db.importedReport(spec.teamId,spec.siteId,report)).totals.matched_rows).toBe('0');
  expect((await db.previewImport(spec.teamId,spec.siteId,spec.id)).canPublish).toBe(true);
  expect((await db.publishImport(spec.teamId,spec.siteId,spec.id)).duplicate).toBe(false);
  expect((await db.publishImport(spec.teamId,spec.siteId,spec.id)).duplicate).toBe(true);
  expect((await db.stageImport(spec,[source()])).state).toBe('published');
  expect((await db.importedReport(spec.teamId,spec.siteId,report)).totals).toMatchObject({visitors:'25',visits:'30',pageviews:'50',bounces:'7',visit_duration:'540'});
  await db.ingest({id:'native',teamId:spec.teamId,events:[native(Date.UTC(2024,1,1,12))]});
  await db.close(); stores.splice(stores.indexOf(db),1);
  const reopened = await AnalyticsStore.open(join(dir,'db')); stores.push(reopened);
  expect((await reopened.importedReport(spec.teamId,spec.siteId,report)).totals.pageviews).toBe('50');
  await reopened.revokeImport(spec.teamId,spec.siteId,spec.id);
  expect((await reopened.importedReport(spec.teamId,spec.siteId,report)).coverage).toHaveLength(0);
  expect((await reopened.overview({teamId:spec.teamId,siteId:spec.siteId,start:Date.UTC(2024,1,1),end:Date.UTC(2024,1,2),timezone:'UTC'})).pageviews).toBe(1);
  await expect(reopened.stageImport(spec,[source()])).rejects.toThrow('Revoked');
});

test('published duplicate packages, overlapping files and native ranges are rejected in both directions', async()=>{
  const {db,source} = await setup(); await db.stageImport(spec,[source()]); await db.publishImport(spec.teamId,spec.siteId,spec.id);
  await db.stageImport({...spec,id:'duplicate'},[source()]);
  expect((await db.previewImport(spec.teamId,spec.siteId,'duplicate')).conflicts.map(c=>c.reason)).toContain('duplicate_package');
  await expect(db.publishImport(spec.teamId,spec.siteId,'duplicate')).rejects.toMatchObject({status:409});
  expect(await db.ingest({id:'overlap',teamId:spec.teamId,events:[native(Date.UTC(2024,0,15))]})).toEqual({duplicate:false,written:0,skipped:1});
  await db.ingest({id:'native-first',teamId:spec.teamId,events:[native(Date.UTC(2024,1,1))]});
  const next=source('date,visitors\n2024-02-01,1\n','imported_visitors_20240201_20240201.csv');
  await db.stageImport({...spec,id:'native-overlap'},[next]);
  expect((await db.previewImport(spec.teamId,spec.siteId,'native-overlap')).conflicts.map(c=>c.reason)).toContain('native_event_coverage');
  await db.stageImport({...spec,id:'internal-overlap',siteId:'other'},[source(),source('date,visitors\n2024-01-02,1\n','imported_visitors_20240102_20240102.csv')]);
  expect((await db.previewImport(spec.teamId,'other','internal-overlap')).conflicts.map(c=>c.reason)).toContain('overlapping_package_files');
});

test('missing metrics stay null, large counts remain exact, and team/site/timezone isolation survives attachment eviction', async()=>{
  const {db,source} = await setup();
  await db.stageImport(spec,[source('date,visitors\n2024-01-01,18446744073709551615\n2024-01-02,1\n')]);
  await db.publishImport(spec.teamId,spec.siteId,spec.id);
  const result=await db.importedReport(spec.teamId,spec.siteId,{...report,groupBy:['date'],limit:1});
  expect(result.totals.visitors).toBe('18446744073709551616'); expect(result.totals.visits).toBeNull(); expect(result.hasMore).toBe(true);
  expect(result.rows[0]!.date).toBe('2024-01-01');
  expect((await db.importedReport('other-team',spec.siteId,report)).totals.matched_rows).toBe('0');
  expect((await db.importedReport(spec.teamId,'other-site',report)).totals.matched_rows).toBe('0');
  await expect(db.publishImport(spec.teamId,'other-site',spec.id)).rejects.toMatchObject({status:404});
  await expect(db.stageImport({...spec,siteId:'other-site'},[source()])).rejects.toThrow('identity');
  const mismatch=await db.importedReport(spec.teamId,spec.siteId,{...report,timezone:'Asia/Shanghai'});
  expect(mismatch.totals.matched_rows).toBe('0'); expect(mismatch.excluded).toEqual([{importId:spec.id,reason:'timezone_mismatch'}]);
});

test('calendar coverage uses source timezone DST boundaries and does not leak unrelated file ranges', async()=>{
  const {db,source} = await setup(); const dst={...spec,timezone:'America/New_York'};
  await db.stageImport(dst,[source('date,visitors\n2024-03-10,1\n','imported_visitors_20240310_20240310.csv'),source('date,visitors\n2024-03-12,2\n','imported_visitors_20240312_20240312.csv')]);
  const preview=await db.previewImport(spec.teamId,spec.siteId,spec.id);
  expect(Number(preview.ranges[0]!.end_at)-Number(preview.ranges[0]!.start_at)).toBe(23*3600000);
  expect(Number(preview.ranges[0]!.start_at)).toBe(Date.parse('2024-03-10T05:00:00Z'));
  await db.publishImport(spec.teamId,spec.siteId,spec.id);
  const result=await db.importedReport(spec.teamId,spec.siteId,{...report,startDate:'2024-03-10',endDate:'2024-03-10',timezone:dst.timezone});
  expect(result.coverage).toHaveLength(1); expect(result.totals.visitors).toBe('1');
});

test('a failed multi-chunk import resumes durably and refuses changed earlier chunks', async()=>{
  const {db,source} = await setup();
  const header='date,visitors,visits,pageviews,bounces,visit_duration\n';
  const rows=Array.from({length:4000},()=> '2024-01-01,1,2,3,1,1000000000000000000\n').join('');
  await expect(db.stageImport(spec,[source(header+rows+'2024-01-01,-1,2,3,1,4\n')])).rejects.toMatchObject({status:422});
  expect((await db.listImports(spec.teamId,spec.siteId))[0]!.state).toBe('failed');
  expect((await db.importedReport(spec.teamId,spec.siteId,report)).totals.matched_rows).toBe('0');
  await expect(db.stageImport(spec,[source(header+rows.replace('2024-01-01,1,','2024-01-01,2,'))])).rejects.toThrow('changed during retry');
  const good=await db.stageImport(spec,[source(header+rows)]); expect(good.state).toBe('ready');
  await db.publishImport(spec.teamId,spec.siteId,spec.id);
  expect((await db.importedReport(spec.teamId,spec.siteId,report)).totals.visitors).toBe('4000');
},30000);

test('an empty source with missing columns preserves unavailable totals rather than inventing zeros',async()=>{
  const {db,source}=await setup();
  await db.stageImport(spec,[source('date,visitors\n')]);await db.publishImport(spec.teamId,spec.siteId,spec.id);
  const result=await db.importedReport(spec.teamId,spec.siteId,report);
  expect(result.totals).toMatchObject({matched_rows:'0',visitors:'0',pageviews:null,visits:null});
  expect(result.coverage).toHaveLength(1);
  const absent=await db.importedReport(spec.teamId,'another',report);expect(absent.totals.visitors).toBeNull();
});
