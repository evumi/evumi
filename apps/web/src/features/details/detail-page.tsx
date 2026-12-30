import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import { useEffect, useState, useMemo } from 'react';
import { hashKey, useQuery, useQueryClient } from '@tanstack/react-query';
import { useReactTable, getCoreRowModel, flexRender, type ColumnDef, type SortingState, type VisibilityState } from '@evumi/data-table';
import { Button } from '@evumi/ui/components/button';
import { Input } from '@evumi/ui/components/input';
import { Table,TableBody,TableCell,TableHead,TableHeader,TableRow } from '@evumi/ui/components/table';
import { DropdownMenu,DropdownMenuTrigger,DropdownMenuContent,DropdownMenuCheckboxItem } from '@evumi/ui/components/dropdown-menu';
import { Dialog,DialogContent,DialogHeader,DialogTitle,DialogDescription } from '@evumi/ui/components/dialog';
import { ErrorState,formatNumber } from '@evumi/ui';
import { Skeleton } from '@evumi/ui/components/skeleton';
import { ArrowDown,ArrowUp,ChevronLeft,ChevronRight,Search,SlidersHorizontal,ArrowRight } from 'lucide-react';
import type { Site,DetailKind,DetailRow,DetailReport,TimelineEvent,DashboardFilter } from '@evumi/shared';
import { BrandIcon } from '../reports/brand-icon';
import { api } from '../../lib/api';
import { onReportResume, reportQueryOptions, reportRefreshWindow, type ReportScope } from '../../lib/report-query';
import { safeReportRange,type DateSelection } from '../../lib/report-range';
import { useDebouncedValue, useScopedState } from '../../lib/use-debounced-value';
export const detailTitles={get pages() { return m.pages_452c7b(); },get events() { return m.events_c56020(); },get sessions() { return m.sessions_a63280(); },get realtime() { return m.realtime_c69ec2(); },seo:'SEO'};
const duration=(v:number|null|undefined)=>{if(v==null)return '—';const seconds=Math.max(0,Math.round(v));return seconds<60?m.values_e9dc5d({p0: seconds}):m.valuem_values_ce597b({p0: Math.floor(seconds/60), p1: seconds%60});};
const numericColumns=new Set(['duration','events','pageviews','visitors','visits','bounceRate']);
function Sparkline({data=[]}:{data?:DetailRow['trend']}){const max=Math.max(1,...data.map(p=>p.value));return <svg role="img" aria-label={m.trend_for_the_selected_period_435b5d()} viewBox="0 0 112 26" className="h-7 w-28 text-primary"><title>{m.event_trend_for_the_selected_81b1f5()}</title>{data.map((p,i)=><rect key={i} x={i*4} y={25-p.value/max*23} width="3" height={p.value/max*23} rx=".5" fill="currentColor"/>)}</svg>}
export function DetailPage({site,kind,selection,filters,now}:{site:Site;kind:Exclude<DetailKind,'realtime'>;selection:DateSelection;filters:DashboardFilter[];now?:number}){
 const client=useQueryClient();
 const scopeKey=useMemo(()=>JSON.stringify([selection.period??null,selection.from??null,selection.to??null,filters]),[selection.period,selection.from,selection.to,filters]);
 const [search,setSearch]=useState(''),[page,setPage]=useScopedState(scopeKey,0),[sorting,setSorting]=useState<SortingState>([]),[visibility,setVisibility]=useState<VisibilityState>({}),[session,setSession]=useScopedState<DetailRow|null>(scopeKey,null);
 const deferred=useDebouncedValue(search, 200);
 const [localNow,setLocalNow]=useState(Date.now);
 useEffect(()=>{if(now!==undefined)return;return onReportResume(()=>setLocalNow(Date.now()));},[now]);
 const cutoff=now??localNow;
 const range=useMemo(()=>safeReportRange(selection,cutoff,site.timezone),[selection.period,selection.from,selection.to,cutoff,site.timezone]);
 // Stable range prevents a query on every render while retaining calendar semantics.
 const end=range.end,start=range.start;
 const scope={start,end,filters};
 const reportScope=useMemo<ReportScope>(()=>({
   site, start, end, filters, interval: range.interval,
   refreshWindow: reportRefreshWindow(selection, cutoff, site.timezone),
 }),[site,start,end,filters,range.interval,selection,cutoff]);
 const options=reportQueryOptions<DetailReport>(client,reportScope,`details:${kind}`,[deferred,page,sorting]);
 const context=hashKey(reportQueryOptions(client,reportScope,`details:${kind}`).queryKey.slice(0,4));
 const query=useQuery({
   ...options,
   meta:{reportContext:context},
   placeholderData:(previous,previousQuery)=>(previousQuery?.meta?.reportContext===context?previous:undefined)??options.placeholderData(),
   queryFn:({ signal }: { signal: AbortSignal }) =>api<DetailReport>(`/api/sites/${site.id}/reports/${kind}/details`,{...scope,search:deferred,offset:page*25,limit:25,sort:sorting[0]?.id,direction:sorting[0]?.desc===false?'asc':'desc'}, undefined, signal),
 });
 const locale=getLocale();
 const columns=useMemo<ColumnDef<DetailRow>[]>(()=>{
 const metric=(id:keyof DetailRow,title:string,render?:(r:DetailRow)=>React.ReactNode):ColumnDef<DetailRow>=>({id,accessorKey:id,header:title,size:110,cell:({row,getValue})=>render?render(row.original):formatNumber(Number(getValue()))});
 return kind==='sessions'?[
 {id:'startedAt',accessorKey:'startedAt',header:m.started_at_6a9906(),size:160,cell:({row})=><span className="text-muted-foreground">{new Date(row.original.startedAt!).toLocaleString(locale,{timeZone:site.timezone,month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'})}</span>},
 {id:'session',header:m.sessions_a63280(),size:145,enableSorting:false,cell:({row})=><Button variant="link" size="sm" className="px-0 font-mono" onClick={()=>setSession(row.original)}>{row.original.id.slice(0,8)}…<ArrowRight className="size-3"/></Button>},
 {id:'entryPage',accessorKey:'entryPage',header:m.entry_pages_b2fc1f(),size:230,enableSorting:false},
 {id:'exitPage',accessorKey:'exitPage',header:m.exit_pages_68962c(),size:230,enableSorting:false},
 metric('duration',m.duration_04a95e(),r=>duration(r.duration)),metric('events',m.events_c56020()),
 {id:'source',accessorKey:'source',header:m.sources_a488e9(),size:180,enableSorting:false,cell:({row})=><span className="flex items-center gap-2"><BrandIcon kind="source" name={row.original.source||''}/>{row.original.source||m.direct_762cd9()}</span>},
 {id:'city',header:m.location_1fb4d5(),size:160,enableSorting:false,cell:({row})=>row.original.city||row.original.country||m.unknown_4d8c1c()},
 {id:'os',accessorKey:'os',header:m.os_5b50d7(),size:130,enableSorting:false,cell:({row})=><span className="flex items-center gap-2"><BrandIcon kind="os" name={row.original.os||''}/>{row.original.os||m.unknown_4d8c1c()}</span>},
 ]:[{id:'name',accessorKey:'name',header:kind==='pages'?m.page_path_c481e0():m.event_name_cb48b5(),size:320,cell:({getValue})=><span title={String(getValue())} className="block truncate font-medium">{String(getValue())}</span>},{id:'trend',header:m.trend_9b59e6(),size:140,enableSorting:false,cell:({row})=><Sparkline data={row.original.trend}/>},metric(kind==='pages'?'pageviews':'events',kind==='pages'?m.pageviews_cdf0bd():m.occurrences_c848d9()),metric('visitors',m.visitors_8b358d()),metric('visits',m.sessions_a63280()),metric('bounceRate',m.bounce_rate_2ec91d(),r=>r.bounceRate==null?'—':`${r.bounceRate.toFixed(1)}%`),metric('duration',m.session_duration_677b2e(),r=>duration(r.duration))];
 },[kind,locale,site.timezone]);
 const table=useReactTable({data:query.data?.rows||[],columns,getCoreRowModel:getCoreRowModel(),manualSorting:true,state:{sorting,columnVisibility:visibility},onSortingChange:u=>{setSorting(u);setPage(0)},onColumnVisibilityChange:setVisibility});
 return <section className="space-y-5"><div><h1 className="text-2xl font-semibold">{detailTitles[kind]}</h1><p className="mt-1 text-sm text-muted-foreground">{kind==='pages'?m.explore_page_traffic_trends_and_9e0e1a():kind==='events'?m.explore_custom_event_activity_and_9a56f2():m.explore_anonymous_sessions_and_their_e0cf20()}</p></div><div className="flex items-center justify-between gap-3"><div className="relative w-64 max-w-full"><Search className="absolute left-3 top-2.5 size-4 text-muted-foreground"/><Input aria-label={m.search_value_ae41bc({p0: detailTitles[kind]})} className="h-9 pl-9" disabled={site.publicAccess && site.publicSettings?.hidePaths && kind==='pages'} placeholder={m.search_value_8e2b14({p0: detailTitles[kind]})} value={search} onChange={e=>{setSearch(e.target.value);setPage(0)}}/></div><DropdownMenu><DropdownMenuTrigger asChild><Button variant="outline" size="36" iconLeft={<SlidersHorizontal/>}>{m.columns_3cb047()}</Button></DropdownMenuTrigger><DropdownMenuContent align="end">{table.getAllLeafColumns().map((c,i)=><DropdownMenuCheckboxItem key={c.id} checked={c.getIsVisible()} disabled={i===0} onCheckedChange={v=>c.toggleVisibility(v)}>{String(c.columnDef.header)}</DropdownMenuCheckboxItem>)}</DropdownMenuContent></DropdownMenu></div>
 {query.error?<ErrorState error={query.error} retry={()=>void query.refetch()}/>:<div className="overflow-hidden rounded-md bg-card"><div className="overflow-auto" aria-busy={query.isFetching}><Table style={{minWidth:table.getTotalSize()}}><TableHeader>{table.getHeaderGroups().map(h=><TableRow key={h.id}>{h.headers.map(c=><TableHead className={numericColumns.has(c.id)?"text-right":""} style={{width:c.getSize()}} key={c.id} aria-sort={c.column.getIsSorted()==='desc'?'descending':c.column.getIsSorted()==='asc'?'ascending':'none'}>{c.column.getCanSort()?<Button variant="ghost" size="32" className={`${numericColumns.has(c.id)?"-mr-2":"-ml-2"} px-2 text-xs text-muted-foreground`} onClick={c.column.getToggleSortingHandler()}>{flexRender(c.column.columnDef.header,c.getContext())}{c.column.getIsSorted()==='desc'?<ArrowDown className="size-3"/>:c.column.getIsSorted()==='asc'?<ArrowUp className="size-3"/>:null}</Button>:flexRender(c.column.columnDef.header,c.getContext())}</TableHead>)}</TableRow>)}</TableHeader><TableBody>{query.isPending?<TableRow><TableCell colSpan={columns.length}><Skeleton className="h-72"/></TableCell></TableRow>:table.getRowModel().rows.map(row=><TableRow key={row.original.id}>{row.getVisibleCells().map(cell=><TableCell key={cell.id} className={`h-12 max-w-0 truncate py-2 text-sm tabular-nums ${numericColumns.has(cell.column.id)?"text-right":""}`} title={typeof cell.getValue()==='string'?String(cell.getValue()):undefined}>{flexRender(cell.column.columnDef.cell,cell.getContext())}</TableCell>)}</TableRow>)}{!query.isPending&&!query.data?.rows.length&&<TableRow><TableCell colSpan={columns.length} className="h-48 text-center text-muted-foreground">{m.no_results_for_the_current_aec383()}{detailTitles[kind]}{m.data_5440f7()}</TableCell></TableRow>}</TableBody></Table></div><div className="flex items-center justify-between border-t border-border px-4 py-3 text-xs text-muted-foreground"><span>{m.total_76e547()} {formatNumber(query.data?.total||0)} {m.items_page_6c7d68()} {page+1} {m.label_d24d3c()}</span><div className="flex gap-2"><Button variant="ghost" size="icon-32" aria-label={m.previous_c9b9ae()} disabled={!page||query.isFetching} onClick={()=>setPage(p=>p-1)}><ChevronLeft/></Button><Button variant="ghost" size="icon-32" aria-label={m.next_8a8542()} disabled={!query.data?.hasMore||query.isFetching} onClick={()=>setPage(p=>p+1)}><ChevronRight/></Button></div></div></div>}
 <p className="text-xs leading-5 text-muted-foreground">{m.this_page_shows_collected_raw_def719()}</p>
 <p className="text-right text-[10px] text-muted-foreground"><a href="https://db-ip.com" target="_blank" rel="noreferrer">IP Geolocation by DB-IP</a></p>
 <Dialog open={!!session} onOpenChange={o=>{if(!o)setSession(null)}}><DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl"><DialogHeader><DialogTitle>{m.visit_timeline_fe4a20()}</DialogTitle><DialogDescription>{session?.id}</DialogDescription></DialogHeader>{session&&<Timeline site={site} scope={scope} id={session.id}/>}</DialogContent></Dialog></section>
}
export function Timeline({site,scope,id}:{site:Site;scope:object;id:string}){const q=useQuery({queryKey:['timeline',site.id,id,scope],queryFn:({ signal }: { signal: AbortSignal }) =>api<TimelineEvent[]>(`/api/sites/${site.id}/reports/sessions/timeline`,{...scope,sessionId:id}, undefined, signal)});return q.error?<ErrorState error={q.error} retry={()=>void q.refetch()}/>:q.isPending?<Skeleton className="h-64"/>:<ol className="space-y-5 border-l border-border pl-5">{q.data.map(e=><li key={e.id}><div className="text-xs text-muted-foreground">{new Date(e.time).toLocaleTimeString(getLocale(),{timeZone:site.timezone})}</div><p className="mt-1 break-all text-sm font-medium">{e.name==='pageview'?e.pathname:e.name}</p>{Object.keys(e.props).length>0&&<details className="mt-1 text-xs text-muted-foreground"><summary className="cursor-pointer">{m.event_properties_5391f4()}</summary><pre className="mt-2 overflow-auto rounded bg-muted-surface p-3">{JSON.stringify(e.props,null,2)}</pre></details>}</li>)}</ol>}
