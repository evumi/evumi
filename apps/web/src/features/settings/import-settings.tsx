import { CeImport } from './ce-import';
import { Ga4Import, Ga4QualityNote } from './ga4-import';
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

type ImportFile={filename:string;dataset:string;startDate:string;endDate:string;rows:number;columns:string[];totals:Record<string,string|null>};
type Run={ga4?:{quality?:React.ComponentProps<typeof Ga4QualityNote>['quality'];progress?:{dataset:string;date:string;offset:number;rows:number}};id:string;filename:string;timezone:string;state:string;error:string|null;summary:{rows:number;files:ImportFile[]}|null};
type Preview={id:string;timezone:string;summary:{rows:number;files:ImportFile[]};conflicts:{filename?:string;reason:string}[];canPublish:boolean};
const states:Record<string,string>={downloading:'正在下载 GA4', 'waiting-quota':'等待 Google 配额 / 重试', uploading:'等待上传',queued:'排队中',processing:'正在校验',staging:'正在校验',ready:'待发布',published:'已发布',failed:'导入失败',revoked:'已移除'};
const reasons:Record<string,string>={duplicate_package:'相同文件包已发布',unfinished_calendar_day:'包含尚未结束的日期',overlapping_package_files:'包内文件的日期范围重叠',published_coverage:'与已发布的历史数据重叠',native_event_coverage:'与现有采集数据重叠'};
const datasets:Record<string,string>={imported_visitors:'总览',imported_sources:'来源',imported_pages:'页面',imported_entry_pages:'入口页面',imported_exit_pages:'出口页面',imported_custom_events:'事件',imported_locations:'地理位置',imported_devices:'设备',imported_browsers:'浏览器',imported_operating_systems:'操作系统'};
const number=(v:string|null|undefined)=>v==null?'—':BigInt(v).toLocaleString();
function Panel({title,description,children}:{title:string;description:string;children:React.ReactNode}){
  return <Card className="gap-0 py-0"><CardContent className="p-5 sm:p-6"><div className="mb-5 border-b border-border pb-5"><h2 className="text-base font-medium">{title}</h2><p className="mt-1.5 text-sm leading-6 text-muted-foreground">{description}</p></div>{children}</CardContent></Card>;
}
export function ImportSettings({site,canManage,source="csv",onSource}:{site:Site;canManage:boolean;source?:"csv"|"ce"|"ga4";onSource:(source:"csv"|"ce"|"ga4")=>void}) {
  const client=useQueryClient(),key=['imports',site.id],base=`/api/sites/${site.id}/imports`;
  const input=useRef<HTMLInputElement>(null),uploadId=useRef<string|null>(null),[file,setFile]=useState<File|null>(null),[timezone,setTimezone]=useState(site.timezone),[progress,setProgress]=useState(0);
  const [selected,setSelected]=useState<Run|null>(null),[remove,setRemove]=useState<Run|null>(null),[history,setHistory]=useState<Run|null>(null);
  const [showRemoved,setShowRemoved]=useState(false);
  const dialogOpener=useRef<HTMLButtonElement|null>(null),fileTrigger=useRef<HTMLButtonElement>(null);
  const restoreFocus=(event:Event)=>{event.preventDefault();const target=dialogOpener.current?.isConnected?dialogOpener.current:fileTrigger.current;target?.focus({preventScroll:true});};
  const runs=useQuery({queryKey:key,queryFn:()=>api<Run[]>(base),refetchInterval:query=>query.state.data?.some(r=>['queued','processing','downloading','waiting-quota'].includes(r.state))?2000:false,refetchIntervalInBackground:false});
  const refresh=()=>{void client.invalidateQueries({queryKey:key});void client.invalidateQueries({queryKey:['import-preview',site.id]});void client.invalidateQueries({predicate:q=>['overview','report','report-expanded','goals','properties','property-values','filter-properties','filter-values'].includes(String(q.queryKey[0]))&&q.queryKey.includes(site.id)});};
  const upload=useMutation({mutationFn:async()=>{
    if(!file)throw new Error('请选择导出文件');
    if(!uploadId.current)uploadId.current=(await api<{id:string}>(base,{filename:file.name,bytes:file.size,timezone})).id;
    await new Promise<void>((resolve,reject)=>{
      const xhr=new XMLHttpRequest();xhr.open('PUT',`${base}/${uploadId.current}/upload`);xhr.withCredentials=true;xhr.setRequestHeader('content-type','application/octet-stream');
      xhr.upload.onprogress=e=>{if(e.lengthComputable)setProgress(Math.min(99,Math.round(e.loaded/e.total*100)));};
      xhr.onerror=()=>reject(new Error('上传中断，请重试'));xhr.timeout=10*60*1000;xhr.ontimeout=()=>reject(new Error('上传超时，请重试'));
      xhr.onload=()=>{let data:any={};try{data=JSON.parse(xhr.responseText);}catch{}if(xhr.status>=200&&xhr.status<300)resolve();else reject(new ApiError(xhr.status,data.error||'上传失败'));};xhr.send(file);
    });
    setProgress(100);uploadId.current=null;setFile(null);if(input.current)input.current.value='';
  },onSettled:refresh});
  const action=useMutation({mutationFn:({run,action}:{run:Run;action:string})=>api(`${base}/${run.id}/${action}`,{}),onSuccess:(_data,variables)=>{if(variables.action==='revoke'&&variables.run.id===uploadId.current)uploadId.current=null;setRemove(null);setSelected(null);refresh();}});
  const preview=useQuery({queryKey:['import-preview',site.id,selected?.id],enabled:!!selected,queryFn:()=>api<Preview>(`${base}/${selected!.id}/preview`,{})});
  const sourceRuns=runs.data?.filter(run=>source==='ga4'?!!run.ga4:!run.ga4)||[];
  const visibleRuns=sourceRuns.filter(run=>showRemoved||run.state!=='revoked');
  return <div className="space-y-6">
    <Tabs className="gap-6" value={source} onValueChange={value=>onSource(value as "csv"|"ce"|"ga4")}><TabsList aria-label="导入来源" className="flex h-auto w-full flex-wrap justify-start gap-1 bg-transparent p-0"><TabsTrigger value="csv">Plausible CSV</TabsTrigger><TabsTrigger value="ce">Plausible CE</TabsTrigger><TabsTrigger value="ga4">Google Analytics</TabsTrigger></TabsList>
    <TabsContent value="csv" forceMount hidden={source!=='csv'}><Panel title="导入 Plausible 历史数据" description="上传 Plausible 导出的 ZIP、CSV 或 CSV.gz 文件。原始采集数据会保留。">
      <div className="mb-5 rounded-md bg-muted/60 px-4 py-3 text-sm leading-6 text-muted-foreground">发布后，支持的历史数据会计入概览、趋势、排行和目标。更多菜单可以关闭历史数据；每张报表的数据来源说明会列出未计入的范围。按天汇总无法还原漏斗和访问路径。</div>
      {canManage?<div className="max-w-md space-y-5">
        <div className="space-y-2"><Label htmlFor="import-file">导出文件</Label><Input ref={input} id="import-file" type="file" accept=".zip,.csv,.gz" className="hidden" disabled={upload.isPending} onChange={e=>{setFile(e.target.files?.[0]||null);uploadId.current=null;upload.reset();setProgress(0);}}/>
          <Button ref={fileTrigger} variant="outline" iconLeft={<FileArchive/>} disabled={upload.isPending} onClick={()=>input.current?.click()}>选择文件</Button>
          {file?<p className="break-all text-sm">{file.name} <span className="text-muted-foreground">· {file.size<1024*1024?`${Math.max(1,Math.ceil(file.size/1024))} KiB`:`${(file.size/1024/1024).toFixed(2)} MiB`}</span></p>:<p className="text-xs text-muted-foreground">单个文件最多 512 MiB。多张 CSV 请打包为 ZIP。</p>}</div>
        <div className="space-y-2"><Label htmlFor="import-timezone">导出数据的时区</Label><Select value={timezone} disabled={upload.isPending||!!uploadId.current} onValueChange={setTimezone}><SelectTrigger id="import-timezone"><SelectValue/></SelectTrigger><SelectContent>{[...new Set([site.timezone,'UTC',...Intl.supportedValuesOf('timeZone')])].map(zone=><SelectItem key={zone} value={zone}>{zone}</SelectItem>)}</SelectContent></Select><p className="text-xs text-muted-foreground">与 Plausible 导出时的站点时区保持一致。</p></div>
        {upload.isPending&&<div role="status" className="space-y-2 text-xs text-muted-foreground"><div className="h-1.5 overflow-hidden rounded-full bg-muted"><div className="h-full bg-primary" style={{width:`${progress}%`}}/></div>正在上传 · {progress}%</div>}
        {upload.error&&<p role="alert" className="text-sm text-destructive">{upload.error.message}</p>}
        {upload.isSuccess&&<p role="status" className="flex items-center gap-1.5 text-sm text-success"><Check className="size-4"/>上传完成，请查看下方导入记录</p>}
        <Button iconLeft={<Upload/>} disabled={!file||upload.isPending} aria-busy={upload.isPending} onClick={()=>upload.mutate()}>{upload.isPending?'上传中…':uploadId.current?'重试上传':'上传并校验'}</Button>
      </div>:<p className="text-sm text-muted-foreground">只有团队所有者和管理员可以导入或移除数据。</p>}
    </Panel></TabsContent>
    <TabsContent value="ce" forceMount hidden={source!=='ce'}><Panel title="迁移 Plausible CE 原始数据" description="支持目录分块上传、断点续传和后台完整性校验。"><CeImport site={site} canManage={canManage}/></Panel></TabsContent>
    <TabsContent value="ga4" forceMount hidden={source!=='ga4'}><Panel title="从 Google Analytics 导入" description="通过 Google 授权迁移 GA4 历史数据，与 Search Console 分别管理。"><Ga4Import site={site} canManage={canManage}/></Panel></TabsContent></Tabs>
    <div hidden={source==='ce'}><Panel title={source==='ga4'?'GA4 导入记录':'CSV 导入记录'} description="校验完成后，预览日期范围和数据量，再发布到历史报表。">
      {!!sourceRuns.some(run=>run.state==='revoked')&&<div className="mb-3 flex justify-end"><Button variant="ghost" size="sm" aria-pressed={showRemoved} onClick={()=>setShowRemoved(!showRemoved)}>{showRemoved?'隐藏已移除':'显示已移除'}</Button></div>}
      {runs.isPending?<Skeleton className="h-32"/>:runs.error?<ErrorState error={runs.error} retry={()=>runs.refetch()}/>:<div className="divide-y divide-border">{visibleRuns.length?visibleRuns.map(run=><div key={run.id} className="flex flex-wrap items-center gap-3 py-4 first:pt-0 last:pb-0"><div className="min-w-0 flex-1 basis-44"><p className="break-all text-sm font-medium">{run.filename}</p><p className="mt-1 text-xs leading-5 text-muted-foreground">{states[run.state]||run.state} · {run.timezone}{run.summary?` · ${formatNumber(run.summary.rows)} 行`:''}</p>{run.ga4?.progress&&<p className="mt-1 text-xs text-muted-foreground">{datasets[run.ga4.progress.dataset]} · {run.ga4.progress.date} · {formatNumber(run.ga4.progress.rows)} 行</p>}{run.ga4?.quality&&<Ga4QualityNote quality={run.ga4.quality}/>} {run.error&&run.state==='failed'&&<p className="mt-1 text-xs text-destructive">{run.error}</p>}</div><div className="flex flex-wrap gap-1">
        {['ready','published'].includes(run.state)&&<Button variant="ghost" size="sm" iconLeft={<Eye/>} onClick={event=>{dialogOpener.current=event.currentTarget;action.reset();setSelected(run);}}>预览</Button>}
        {run.state==='published'&&<Button variant="outline" size="sm" onClick={event=>{dialogOpener.current=event.currentTarget;setHistory(run);}}>历史报表</Button>}
        {canManage&&run.state==='failed'&&<Button variant="outline" size="sm" iconLeft={<RotateCcw/>} disabled={action.isPending} onClick={()=>action.mutate({run,action:'retry'})}>重试</Button>}
        {canManage&&!['revoked','processing','queued','downloading'].includes(run.state)&&<Button variant="ghost" size="icon-32" aria-label={`移除 ${run.filename}`} disabled={action.isPending||upload.isPending} onClick={event=>{dialogOpener.current=event.currentTarget;action.reset();setRemove(run);}}><Trash2 className="size-4"/></Button>}
      </div></div>):<p className="py-6 text-center text-sm text-muted-foreground">暂无有效的导入记录</p>}</div>}
      {action.error&&!selected&&!remove&&<p role="alert" className="mt-3 text-sm text-destructive">{action.error.message}</p>}
    </Panel></div>
    <Dialog open={!!selected} onOpenChange={open=>{if(!open&&!action.isPending)setSelected(null);}}><DialogContent onCloseAutoFocus={restoreFocus} className="max-h-[85dvh] overflow-y-auto sm:max-w-2xl"><DialogHeader><DialogTitle>检查导入数据</DialogTitle><DialogDescription className="break-all">{selected?.filename} · {selected?.timezone}</DialogDescription></DialogHeader>
      {preview.isPending?<Skeleton className="h-40"/>:preview.error?<ErrorState error={preview.error}/>:preview.data&&<>
        <DataTable minWidth={420} label="导入文件预览" data={preview.data.summary.files} columns={[{accessorKey:'dataset',header:'数据',cell:({row})=>datasets[row.original.dataset]||row.original.dataset},{id:'range',header:'日期范围',size:190,cell:({row})=><span className="text-xs">{row.original.startDate} — {row.original.endDate}</span>},{accessorKey:'rows',header:'行数',size:70,cell:({row})=>formatNumber(row.original.rows)}]}/>
        {preview.data.conflicts.length>0?<div role="alert" className="space-y-2 rounded-md bg-destructive/5 p-3 text-sm text-destructive"><p className="font-medium">请先解决以下冲突</p>{preview.data.conflicts.map((c,i)=><p key={i} className="break-all">{reasons[c.reason]||c.reason}{c.filename?`：${c.filename}`:''}</p>)}</div>:<p className="text-sm text-muted-foreground">已核对文件完整性与日期范围，没有发现数据重叠。</p>}
        <Ga4QualityNote quality={selected?.ga4?.quality}/><p className="text-xs leading-5 text-muted-foreground">发布后可在历史报表查询。缺失字段保留为不可用，不会生成虚构的访问事件。</p>
        {action.error&&<p role="alert" className="text-sm text-destructive">{action.error.message}</p>}
        {canManage&&selected?.state==='ready'&&<div className="flex justify-end gap-2"><Button variant="ghost" disabled={action.isPending} onClick={()=>setSelected(null)}>返回</Button><Button disabled={!preview.data.canPublish||action.isPending} aria-busy={action.isPending} onClick={()=>action.mutate({run:selected,action:'publish'})}>{action.isPending?'发布中…':'发布到历史报表'}</Button></div>}
      </>}
    </DialogContent></Dialog>
    <Dialog open={!!remove} onOpenChange={open=>{if(!open&&!action.isPending)setRemove(null);}}><DialogContent onCloseAutoFocus={restoreFocus}><DialogHeader><DialogTitle>移除这次导入？</DialogTitle><DialogDescription>会删除这次导入的历史记录和文件，网站采集的数据会保留。</DialogDescription></DialogHeader><p className="break-all text-sm">{remove?.filename}</p>{action.error&&<p role="alert" className="text-sm text-destructive">{action.error.message}</p>}<div className="flex justify-end gap-2"><Button variant="ghost" disabled={action.isPending} onClick={()=>setRemove(null)}>取消</Button><Button variant="destructive" disabled={action.isPending} onClick={()=>action.mutate({run:remove!,action:'revoke'})}>{action.isPending?'移除中…':'移除导入'}</Button></div></DialogContent></Dialog>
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
  const available=metrics.filter(m=>file.columns.includes(m)).slice(0,3),labels:Record<string,string>={visitors:'访客',visits:'访问',pageviews:'浏览量',events:'事件',entrances:'入口',exits:'出口',bounces:'跳出',visit_duration:'总时长（秒）'};
  return <Dialog open onOpenChange={open=>{if(!open)onClose();}}><DialogContent onCloseAutoFocus={restoreFocus} className="max-h-[85dvh] overflow-y-auto sm:max-w-3xl"><DialogHeader><DialogTitle>历史报表</DialogTitle><DialogDescription>{run.timezone} · {file.startDate} 至 {file.endDate} · 仅已发布的汇总数据</DialogDescription></DialogHeader><Select value={filename} onValueChange={v=>{setFilename(v);setOffset(0);}}><SelectTrigger aria-label="历史数据类型"><SelectValue/></SelectTrigger><SelectContent>{files.map(f=><SelectItem key={f.filename} value={f.filename}>{datasets[f.dataset]} · {f.startDate}</SelectItem>)}</SelectContent></Select>
    {query.isPending?<Skeleton className="h-52"/>:query.error?<ErrorState error={query.error}/>:<DataTable minWidth={Math.max(420,(displayGroups.length>1?272:112)+available.length*100)} label="历史汇总数据" data={query.data.rows} columns={[...displayGroups.map(g=>({accessorKey:g,enableSorting:false,header:g==='date'?'日期':datasets[file.dataset]||g,cell:({row}:any)=><span className={g==='date'?'whitespace-nowrap':'block truncate'} title={row.original[g]??undefined}>{row.original[g]??'未设置'}</span>,...(g==='date'?{size:112}:{})})),...available.map(m=>({accessorKey:m,enableSorting:false,header:labels[m]||m,size:100,cell:({row}:any)=>number(row.original[m])}))]}/>}
    <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground"><span>第 {Math.floor(offset/25)+1} 页</span><div className="flex gap-1"><Button variant="ghost" size="sm" disabled={!offset||query.isFetching} onClick={()=>setOffset(offset-25)}>上一页</Button><Button variant="ghost" size="sm" disabled={!query.data?.hasMore||query.isFetching} onClick={()=>setOffset(offset+25)}>下一页</Button></div></div>
  </DialogContent></Dialog>;
}
