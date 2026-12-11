import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import { CeImport } from './ce-import';
import { Ga4Import, Ga4QualityNote } from './ga4-import';
import { UmamiImport, UmamiImportNote, type UmamiDetails } from './umami-import';
import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@evumi/ui/components/button';
import { Input } from '@evumi/ui/components/input';
import { Label } from '@evumi/ui/components/label';
import { Card, CardContent } from '@evumi/ui/components/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@evumi/ui/components/select';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@evumi/ui/components/dialog';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@evumi/ui/components/tabs';
import { Skeleton } from '@evumi/ui/components/skeleton';
import { ErrorState, formatNumber } from '@evumi/ui';
import { DataTable } from '@evumi/data-table';
import { Upload, FileArchive, RotateCcw, Check, Trash2, Eye } from 'lucide-react';
import type { Site } from '@evumi/shared';
import { api, ApiError } from '../../lib/api';
import { siteReportQuery } from '../../lib/report-query';

type ImportFile={filename:string;dataset:string;startDate:string;endDate:string;rows:number;columns:string[];totals:Record<string,string|null>};
type ImportSource="csv"|"umami"|"ce"|"ga4";
type Run={source?:string;ga4?:{quality?:React.ComponentProps<typeof Ga4QualityNote>['quality'];progress?:{dataset:string;date:string;offset:number;rows:number}};id:string;filename:string;timezone:string;state:string;error:string|null;summary:{rows:number;files:ImportFile[];details?:UmamiDetails}|null};
type Preview={id:string;timezone:string;summary:{rows:number;files:ImportFile[];details?:UmamiDetails};conflicts:{filename?:string;reason:string}[];canPublish:boolean};
const states:Record<string,string>={get downloading() { return m.downloading_ga4_data_6f9791(); }, get 'waiting-quota'() { return m.waiting_for_google_quota_retry_ca170e(); }, get uploading() { return m.awaiting_upload_09c31e(); },get queued() { return m.queued_d6f766(); },get processing() { return m.validating_322bbe(); },get staging() { return m.validating_322bbe(); },get ready() { return m.ready_to_publish_07901d(); },get published() { return m.published_d33472(); },get failed() { return m.import_failed_01aaeb(); },get revoked() { return m.removed_174688(); }};
const reasons:Record<string,string>={get duplicate_package() { return m.this_archive_has_already_been_37784a(); },get unfinished_calendar_day() { return m.includes_dates_that_have_not_26fd84(); },get overlapping_package_files() { return m.date_ranges_overlap_within_the_28a65c(); },get published_coverage() { return m.overlaps_published_historical_data_839bd0(); },get native_event_coverage() { return m.overlaps_collected_data_cea46e(); }};
const datasets:Record<string,string>={get imported_visitors() { return m.overview_a33db5(); },get imported_sources() { return m.sources_a488e9(); },get imported_pages() { return m.pages_452c7b(); },get imported_entry_pages() { return m.entry_pages_b2fc1f(); },get imported_exit_pages() { return m.exit_pages_68962c(); },get imported_custom_events() { return m.events_c56020(); },get imported_locations() { return m.locations_8dc9d6(); },get imported_devices() { return m.devices_e15064(); },get imported_browsers() { return m.browsers_e19c3b(); },get imported_operating_systems() { return m.operating_systems_360480(); }};
const number=(v:string|null|undefined)=>v==null?'—':BigInt(v).toLocaleString(getLocale());
function Panel({title,description,children}:{title:string;description:string;children:React.ReactNode}){
  return <Card className="gap-0 py-0"><CardContent className="p-5 sm:p-6"><div className="mb-5 border-b border-border pb-5"><h2 className="text-base font-medium">{title}</h2><p className="mt-1.5 text-sm leading-6 text-muted-foreground">{description}</p></div>{children}</CardContent></Card>;
}
export function ImportSettings({site,canManage,source="csv",onSource}:{site:Site;canManage:boolean;source?:ImportSource;onSource:(source:ImportSource)=>void}) {
  const client=useQueryClient(),key=['imports',site.id],base=`/api/sites/${site.id}/imports`;
  const input=useRef<HTMLInputElement>(null),uploadId=useRef<string|null>(null),[file,setFile]=useState<File|null>(null),[timezone,setTimezone]=useState(site.timezone),[progress,setProgress]=useState(0);
  const [selected,setSelected]=useState<Run|null>(null),[remove,setRemove]=useState<Run|null>(null),[history,setHistory]=useState<Run|null>(null);
  const [showRemoved,setShowRemoved]=useState(false);
  const dialogOpener=useRef<HTMLButtonElement|null>(null),fileTrigger=useRef<HTMLButtonElement>(null);
  const restoreFocus=(event:Event)=>{event.preventDefault();const target=dialogOpener.current?.isConnected?dialogOpener.current:fileTrigger.current;target?.focus({preventScroll:true});};
  const runs=useQuery({queryKey:key,queryFn:()=>api<Run[]>(base),refetchInterval:query=>query.state.data?.some(r=>['queued','processing','downloading','waiting-quota'].includes(r.state))?2000:false,refetchIntervalInBackground:false});
  const refresh=()=>{void client.invalidateQueries({queryKey:key});void client.invalidateQueries({queryKey:['import-preview',site.id]});const cards=siteReportQuery(site);void client.invalidateQueries({predicate:q=>cards(q)||(['filter-properties','filter-values'].includes(String(q.queryKey[0]))&&q.queryKey[1]===site.id)});};
  const upload=useMutation({meta:{successMessage:m.file_uploaded_validation_is_in_1ab37a()},mutationFn:async()=>{
    if(!file)throw new Error(m.select_an_export_file_4d9b44());
    if(!uploadId.current)uploadId.current=(await api<{id:string}>(base,{filename:file.name,bytes:file.size,timezone})).id;
    await new Promise<void>((resolve,reject)=>{
      const xhr=new XMLHttpRequest();xhr.open('PUT',`${base}/${uploadId.current}/upload`);xhr.withCredentials=true;xhr.setRequestHeader('content-type','application/octet-stream');
      xhr.upload.onprogress=e=>{if(e.lengthComputable)setProgress(Math.min(99,Math.round(e.loaded/e.total*100)));};
      xhr.onerror=()=>reject(new Error(m.upload_interrupted_please_try_again_5647ce()));xhr.timeout=10*60*1000;xhr.ontimeout=()=>reject(new Error(m.upload_timed_out_please_try_d5c73a()));
      xhr.onload=()=>{let data:any={};try{data=JSON.parse(xhr.responseText);}catch{}if(xhr.status>=200&&xhr.status<300)resolve();else reject(new ApiError(xhr.status,data.error||m.upload_failed_219481()));};xhr.send(file);
    });
    setProgress(100);uploadId.current=null;setFile(null);if(input.current)input.current.value='';
  },onSettled:refresh});
  const action=useMutation({meta:{successMessage:m.request_submitted_check_the_import_bf51be()},mutationFn:({run,action}:{run:Run;action:string})=>api(`${base}/${run.id}/${action}`,{}),onSuccess:(_data,variables)=>{if(variables.action==='revoke'&&variables.run.id===uploadId.current)uploadId.current=null;setRemove(null);setSelected(null);refresh();}});
  const preview=useQuery({queryKey:['import-preview',site.id,selected?.id],enabled:!!selected,queryFn:()=>api<Preview>(`${base}/${selected!.id}/preview`,{})});
  const sourceRuns=runs.data?.filter(run=>source==='ga4'?!!run.ga4:source==='umami'?run.source==='umami':!run.ga4&&run.source!=='umami')||[];
  const visibleRuns=sourceRuns.filter(run=>showRemoved||run.state!=='revoked');
  return <div className="space-y-6">
    <Tabs className="gap-6" value={source} onValueChange={value=>onSource(value as ImportSource)}><TabsList aria-label={m.import_source_53b599()} className="flex h-auto w-full flex-wrap justify-start gap-1 bg-transparent p-0"><TabsTrigger value="csv">Plausible CSV</TabsTrigger><TabsTrigger value="ce">Plausible CE</TabsTrigger><TabsTrigger value="ga4">Google Analytics</TabsTrigger><TabsTrigger value="umami">Umami</TabsTrigger></TabsList>
    <TabsContent value="csv" forceMount hidden={source!=='csv'}><Panel title={m.import_plausible_history_f877e8()} description={m.upload_zip_csv_or_csv_9fc8a4()}>
      <div className="mb-5 rounded-md bg-muted/60 px-4 py-3 text-sm leading-6 text-muted-foreground">{m.once_published_supported_history_appears_4dc16a()}</div>
      {canManage?<div className="max-w-md space-y-5">
        <div className="space-y-2"><Label htmlFor="import-file">{m.export_file_5fc9b8()}</Label><Input ref={input} id="import-file" type="file" accept=".zip,.csv,.gz" className="hidden" disabled={upload.isPending} onChange={e=>{setFile(e.target.files?.[0]||null);uploadId.current=null;upload.reset();setProgress(0);}}/>
          <Button ref={fileTrigger} variant="outline" iconLeft={<FileArchive/>} disabled={upload.isPending} onClick={()=>input.current?.click()}>{m.choose_file_822fb3()}</Button>
          {file?<p className="break-all text-sm">{file.name} <span className="text-muted-foreground">· {file.size<1024*1024?`${Math.max(1,Math.ceil(file.size/1024))} KiB`:`${(file.size/1024/1024).toFixed(2)} MiB`}</span></p>:<p className="text-xs text-muted-foreground">{m.up_to_512_mib_per_29f263()}</p>}</div>
        <div className="space-y-2"><Label htmlFor="import-timezone">{m.export_timezone_7778cb()}</Label><Select value={timezone} disabled={upload.isPending||!!uploadId.current} onValueChange={setTimezone}><SelectTrigger id="import-timezone"><SelectValue/></SelectTrigger><SelectContent>{[...new Set([site.timezone,'UTC',...Intl.supportedValuesOf('timeZone')])].map(zone=><SelectItem key={zone} value={zone}>{zone}</SelectItem>)}</SelectContent></Select><p className="text-xs text-muted-foreground">{m.use_the_same_site_timezone_674a60()}</p></div>
        {upload.isPending&&<div role="status" className="space-y-2 text-xs text-muted-foreground"><div className="h-1.5 overflow-hidden rounded-full bg-muted"><div className="h-full bg-primary" style={{width:`${progress}%`}}/></div>{m.uploading_4f6906()} {progress}%</div>}
        {upload.error&&<p role="alert" className="text-sm text-destructive">{upload.error.message}</p>}
        {upload.isSuccess&&<p role="status" className="flex items-center gap-1.5 text-sm text-success"><Check className="size-4"/>{m.upload_complete_see_the_import_914ebc()}</p>}
        <Button iconLeft={<Upload/>} disabled={!file||upload.isPending} aria-busy={upload.isPending} onClick={()=>upload.mutate()}>{upload.isPending?m.uploading_ce1c9d():uploadId.current?m.retry_upload_732992():m.upload_and_validate_599a57()}</Button>
      </div>:<p className="text-sm text-muted-foreground">{m.only_team_owners_and_administrators_620b97()}</p>}
    </Panel></TabsContent>
    <TabsContent value="ce" forceMount hidden={source!=='ce'}><Panel title={m.migrate_plausible_ce_raw_data_936f3e()} description={m.supports_resumable_folder_uploads_and_6f8194()}><CeImport site={site} canManage={canManage}/></Panel></TabsContent>
    <TabsContent value="umami" forceMount hidden={source!=='umami'}><Panel title={m.umami_import_title()} description={m.umami_import_description()}><UmamiImport site={site} canManage={canManage} onChange={refresh}/></Panel></TabsContent>
    <TabsContent value="ga4" forceMount hidden={source!=='ga4'}><Panel title={m.import_from_google_analytics_dab3a1()} description={m.authorize_google_to_migrate_ga4_7c0c04()}><Ga4Import site={site} canManage={canManage}/></Panel></TabsContent></Tabs>
    <div hidden={source==='ce'}><Panel title={source==='ga4'?m.ga4_imports_b1d666():source==='umami'?m.umami_imports():m.csv_imports_5a72e0()} description={m.after_validation_review_the_dates_6b268c()}>
      {!!sourceRuns.some(run=>run.state==='revoked')&&<div className="mb-3 flex justify-end"><Button variant="ghost" size="sm" aria-pressed={showRemoved} onClick={()=>setShowRemoved(!showRemoved)}>{showRemoved?m.hide_removed_imports_e41c35():m.show_removed_imports_2a6c5f()}</Button></div>}
      {runs.isPending?<Skeleton className="h-32"/>:runs.error?<ErrorState error={runs.error} retry={()=>runs.refetch()}/>:<div className="divide-y divide-border">{visibleRuns.length?visibleRuns.map(run=><div key={run.id} className="flex flex-wrap items-center gap-3 py-4 first:pt-0 last:pb-0"><div className="min-w-0 flex-1 basis-44"><p className="break-all text-sm font-medium">{run.filename}</p><p className="mt-1 text-xs leading-5 text-muted-foreground">{states[run.state]||run.state} · {run.timezone}{run.summary?m.value_rows_51a936({p0: formatNumber(run.summary.rows)}):''}</p>{run.ga4?.progress&&<p className="mt-1 text-xs text-muted-foreground">{datasets[run.ga4.progress.dataset]} · {run.ga4.progress.date} · {formatNumber(run.ga4.progress.rows)} {m.rows_4cc7b0()}</p>}{run.ga4?.quality&&<Ga4QualityNote quality={run.ga4.quality}/>} {run.error&&run.state==='failed'&&<p className="mt-1 text-xs text-destructive">{run.error}</p>}</div><div className="flex flex-wrap gap-1">
        {['ready','published'].includes(run.state)&&<Button variant="ghost" size="sm" iconLeft={<Eye/>} onClick={event=>{dialogOpener.current=event.currentTarget;action.reset();setSelected(run);}}>{m.preview_13d61f()}</Button>}
        {run.state==='published'&&<Button variant="outline" size="sm" onClick={event=>{dialogOpener.current=event.currentTarget;setHistory(run);}}>{m.historical_reports_76c23d()}</Button>}
        {canManage&&run.state==='failed'&&<Button variant="outline" size="sm" iconLeft={<RotateCcw/>} disabled={action.isPending} onClick={()=>action.mutate({run,action:'retry'})}>{m.retry_b8784c()}</Button>}
        {canManage&&!['revoked','processing','queued','downloading'].includes(run.state)&&<Button variant="ghost" size="icon-32" aria-label={m.remove_value_912bb1({p0: run.filename})} disabled={action.isPending||upload.isPending} onClick={event=>{dialogOpener.current=event.currentTarget;action.reset();setRemove(run);}}><Trash2 className="size-4"/></Button>}
      </div></div>):<p className="py-6 text-center text-sm text-muted-foreground">{m.no_active_imports_3c28f1()}</p>}</div>}
      {action.error&&!selected&&!remove&&<p role="alert" className="mt-3 text-sm text-destructive">{action.error.message}</p>}
    </Panel></div>
    <Dialog open={!!selected} onOpenChange={open=>{if(!open&&!action.isPending)setSelected(null);}}><DialogContent onCloseAutoFocus={restoreFocus} className="max-h-[85dvh] overflow-y-auto sm:max-w-2xl"><DialogHeader><DialogTitle>{m.review_import_211cdd()}</DialogTitle><DialogDescription className="break-all">{selected?.filename} · {selected?.timezone}</DialogDescription></DialogHeader>
      {preview.isPending?<Skeleton className="h-40"/>:preview.error?<ErrorState error={preview.error}/>:preview.data&&<>
        <DataTable minWidth={420} label={m.import_preview_e9f5bf()} data={preview.data.summary.files} columns={[{accessorKey:'dataset',header:m.data_5440f7(),cell:({row})=>datasets[row.original.dataset]||row.original.dataset},{id:'range',header:m.date_range_c95ff6(),size:190,cell:({row})=><span className="text-xs">{row.original.startDate} — {row.original.endDate}</span>},{accessorKey:'rows',header:m.rows_b64884(),size:70,cell:({row})=>formatNumber(row.original.rows)}]}/>
        {preview.data.conflicts.length>0?<div role="alert" className="space-y-2 rounded-md bg-destructive/5 p-3 text-sm text-destructive"><p className="font-medium">{m.resolve_these_conflicts_first_d333ba()}</p>{preview.data.conflicts.map((c,i)=><p key={i} className="break-all">{c.filename?m.import_conflict_with_file({ reason: reasons[c.reason]||c.reason, filename: c.filename }):(reasons[c.reason]||c.reason)}</p>)}</div>:<p className="text-sm text-muted-foreground">{m.file_integrity_and_date_ranges_013af4()}</p>}
        <UmamiImportNote details={preview.data.summary.details}/>
        <Ga4QualityNote quality={selected?.ga4?.quality}/><p className="text-xs leading-5 text-muted-foreground">{m.published_data_becomes_available_in_093efe()}</p>
        {action.error&&<p role="alert" className="text-sm text-destructive">{action.error.message}</p>}
        {canManage&&selected?.state==='ready'&&<div className="flex justify-end gap-2"><Button variant="ghost" disabled={action.isPending} onClick={()=>setSelected(null)}>{m.back_572cf4()}</Button><Button disabled={!preview.data.canPublish||action.isPending} aria-busy={action.isPending} onClick={()=>action.mutate({run:selected,action:'publish'})}>{action.isPending?m.publishing_c7f77b():m.publish_to_historical_reports_6d7cdd()}</Button></div>}
      </>}
    </DialogContent></Dialog>
    <Dialog open={!!remove} onOpenChange={open=>{if(!open&&!action.isPending)setRemove(null);}}><DialogContent onCloseAutoFocus={restoreFocus}><DialogHeader><DialogTitle>{m.remove_this_import_4f2100()}</DialogTitle><DialogDescription>{m.this_deletes_the_imported_history_dc32f5()}</DialogDescription></DialogHeader><p className="break-all text-sm">{remove?.filename}</p>{action.error&&<p role="alert" className="text-sm text-destructive">{action.error.message}</p>}<div className="flex justify-end gap-2"><Button variant="ghost" disabled={action.isPending} onClick={()=>setRemove(null)}>{m.cancel_2cd0f3()}</Button><Button variant="destructive" disabled={action.isPending} onClick={()=>action.mutate({run:remove!,action:'revoke'})}>{action.isPending?m.removing_19c4ca():m.remove_import_9194ad()}</Button></div></DialogContent></Dialog>
    {history&&<HistoryReport site={site} run={history} onClose={()=>setHistory(null)} restoreFocus={restoreFocus}/>}
  </div>;
}
function HistoryReport({site,run,onClose,restoreFocus}:{site:Site;run:Run;onClose:()=>void;restoreFocus:(event:Event)=>void}) {
  const files=run.summary!.files,[filename,setFilename]=useState(files[0]!.filename),file=files.find(f=>f.filename===filename)!,[offset,setOffset]=useState(0);
  const metrics=['visitors','visits','pageviews','events','entrances','exits','bounces','visit_duration','total_scroll_depth','total_scroll_depth_visits','total_time_on_page','total_time_on_page_visits'];
  const primary:Record<string,string>={imported_sources:'source',imported_pages:'page',imported_entry_pages:'entry_page',imported_exit_pages:'exit_page',imported_custom_events:'name',imported_locations:'country',imported_devices:'device',imported_browsers:'browser',imported_operating_systems:'operating_system'};
  const dimension=primary[file.dataset],groupBy=dimension&&file.columns.includes(dimension)?['date',dimension]:['date'];
  const displayGroups=groupBy.length>1?[groupBy[1]!,'date']:groupBy;
  const query=useQuery({queryKey:['import-history',site.id,run.id,filename,offset],queryFn:()=>api<{rows:Record<string,string|null>[];hasMore:boolean}>(`/api/sites/${site.id}/imports/report`,{dataset:file.dataset,startDate:file.startDate,endDate:file.endDate,timezone:run.timezone,groupBy,offset,limit:25})});
  const available=metrics.filter(m=>file.columns.includes(m)).slice(0,3),labels:Record<string,string>={visitors:m.visitors_8b358d(),visits:m.visits_9cff68(),pageviews:m.pageviews_cdf0bd(),events:m.events_c56020(),entrances:m.entries_1a7930(),exits:m.exits_701609(),bounces:m.bounces_9204ff(),visit_duration:m.total_duration_seconds_1114b2()};
  return <Dialog open onOpenChange={open=>{if(!open)onClose();}}><DialogContent onCloseAutoFocus={restoreFocus} className="max-h-[85dvh] overflow-y-auto sm:max-w-3xl"><DialogHeader><DialogTitle>{m.historical_reports_76c23d()}</DialogTitle><DialogDescription>{run.timezone} · {file.startDate} {m.to_65edbf()} {file.endDate} {m.published_aggregates_only_62c419()}</DialogDescription></DialogHeader><Select value={filename} onValueChange={v=>{setFilename(v);setOffset(0);}}><SelectTrigger aria-label={m.historical_dataset_8d193e()}><SelectValue/></SelectTrigger><SelectContent>{files.map(f=><SelectItem key={f.filename} value={f.filename}>{datasets[f.dataset]} · {f.startDate}</SelectItem>)}</SelectContent></Select>
    {query.isPending?<Skeleton className="h-52"/>:query.error?<ErrorState error={query.error}/>:<DataTable minWidth={Math.max(420,(displayGroups.length>1?272:112)+available.length*100)} label={m.historical_aggregates_13267e()} data={query.data.rows} columns={[...displayGroups.map(g=>({accessorKey:g,enableSorting:false,header:g==='date'?m.date_70d0c1():datasets[file.dataset]||g,cell:({row}:any)=><span className={g==='date'?'whitespace-nowrap':'block truncate'} title={row.original[g]??undefined}>{row.original[g]??m.not_set_2f5f1d()}</span>,...(g==='date'?{size:112}:{})})),...available.map(m=>({accessorKey:m,enableSorting:false,header:labels[m]||m,size:100,cell:({row}:any)=>number(row.original[m])}))]}/>}
    <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground"><span>{m.page_af50a0()} {Math.floor(offset/25)+1} {m.label_d24d3c()}</span><div className="flex gap-1"><Button variant="ghost" size="sm" disabled={!offset||query.isFetching} onClick={()=>setOffset(offset-25)}>{m.previous_c9b9ae()}</Button><Button variant="ghost" size="sm" disabled={!query.data?.hasMore||query.isFetching} onClick={()=>setOffset(offset+25)}>{m.next_8a8542()}</Button></div></div>
  </DialogContent></Dialog>;
}
