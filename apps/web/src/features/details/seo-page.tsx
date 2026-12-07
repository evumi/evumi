import * as m from "@evumi/i18n/messages";
import { useMemo,useState,useDeferredValue,useRef } from 'react';
import { Link } from '@tanstack/react-router';
import { useQuery,useMutation,useQueryClient } from '@tanstack/react-query';
import type { Site } from '@evumi/shared';
import { Button } from '@evumi/ui/components/button';
import { Input } from '@evumi/ui/components/input';
import { Card,CardContent } from '@evumi/ui/components/card';
import { Select,SelectContent,SelectTrigger,SelectItem,SelectValue } from '@evumi/ui/components/select';
import { Tabs,TabsList,TabsTrigger } from '@evumi/ui/components/tabs';
import { Dialog,DialogContent,DialogHeader,DialogTitle,DialogDescription } from '@evumi/ui/components/dialog';
import { ErrorState,formatNumber,TrendChart } from '@evumi/ui';
import { Skeleton } from '@evumi/ui/components/skeleton';
import { DataTable } from '@evumi/data-table';
import { Search,ArrowUpRight,ChevronLeft,ChevronRight,Plug,Unplug,Loader2 } from 'lucide-react';
import { api } from '../../lib/api';
import { calendarDate,safeReportRange,type DateSelection } from '../../lib/report-range';
type Status={needsReconnect?:boolean;configured:boolean;connected:boolean;property:string|null;canManage:boolean};
type SeoRow={keys?:string[];clicks:number;impressions:number;ctr:number;position:number};
type SeoReport={summary:SeoRow;trend:SeoRow[];rows:SeoRow[];hasMore:boolean;property:string;timezone:string};
export function GoogleConnection({site,onReady}:{site:Site;onReady?:()=>void}){
 const client=useQueryClient(),[property,setProperty]=useState(''),[confirm,setConfirm]=useState(false),[setup,setSetup]=useState(false);
 const connectionButton=useRef<HTMLButtonElement>(null);
 const restoreConnectionFocus=(event:Event)=>{event.preventDefault();connectionButton.current?.focus({preventScroll:true});};
 const status=useQuery({queryKey:['google',site.id],queryFn:()=>api<Status>(`/api/sites/${site.id}/google`)});
 const properties=useQuery({queryKey:['google-properties',site.id],queryFn:()=>api<{url:string;permission:string}[]>(`/api/sites/${site.id}/google/properties`),enabled:!!status.data?.connected&&status.data.canManage});
 const connect=useMutation({mutationFn:()=>api<{url:string}>(`/api/sites/${site.id}/google/connect`,{}),onSuccess:r=>{window.location.assign(r.url)}});
 const choose=useMutation({meta:{successMessage:m.search_property_saved_44f7e0()},mutationFn:()=>api(`/api/sites/${site.id}/google/property`,{property},'PUT'),onSuccess:async()=>{await client.invalidateQueries({queryKey:['google',site.id]});await client.invalidateQueries({queryKey:['seo-status',site.id]});await client.invalidateQueries({queryKey:['seo',site.id]});onReady?.()}});
 const disconnect=useMutation({meta:{successMessage:m.disconnected_772766()},mutationFn:()=>api(`/api/sites/${site.id}/google`,undefined,'DELETE'),onSuccess:async()=>{setConfirm(false);client.removeQueries({queryKey:['seo',site.id]});client.removeQueries({queryKey:['google-properties',site.id]});await client.invalidateQueries({queryKey:['google',site.id]});await client.invalidateQueries({queryKey:['seo-status',site.id]})}});
 if(status.isPending)return <Skeleton className="h-12"/>;if(status.error)return <ErrorState error={status.error}/>;
 const info=status.data;
 return <div className="space-y-4">{info.needsReconnect&&<p className="text-sm text-muted-foreground">{m.the_team_s_google_app_ba4e8f()}</p>}{!info.connected?<><Button ref={connectionButton} size="40" iconLeft={connect.isPending?<Loader2 className="animate-spin"/>:<Plug/>} disabled={!info.canManage||connect.isPending} aria-busy={connect.isPending} onClick={()=>info.configured?connect.mutate():setSetup(true)}>{m.connect_search_console_6892f1()}</Button>{!info.canManage&&<p className="text-sm text-muted-foreground">{m.ask_a_team_administrator_to_dc752c()}</p>}</>:<><div className="flex flex-wrap items-center gap-3"><span className="text-sm text-success">{m.google_connected_47aff1()}</span>{info.canManage&&<Button ref={connectionButton} variant="ghost" size="32" iconLeft={<Unplug/>} onClick={()=>setConfirm(true)}>{m.disconnect_a33f38()}</Button>}</div>{info.canManage&&<div className="flex flex-wrap items-center gap-2"><Select value={property||info.property||''} onValueChange={setProperty}><SelectTrigger aria-label={m.search_console_property_6f4cba()} className="w-full max-w-sm"><SelectValue placeholder={properties.isPending?m.loading_properties_1eee2b():m.select_a_search_console_property_747026()}/></SelectTrigger><SelectContent>{properties.data?.map(p=><SelectItem key={p.url} value={p.url}>{p.url}</SelectItem>)}</SelectContent></Select><Button size="36" disabled={!property||choose.isPending} aria-busy={choose.isPending} onClick={()=>choose.mutate()}>{m.save_property_a9101e()}</Button></div>}{properties.error&&<ErrorState error={properties.error}/>} {properties.data?.length===0&&<p className="text-sm text-muted-foreground">{m.no_verified_property_in_this_eef7a4()} {site.domain} {m.label_978b7f()}</p>}</>}{(connect.error||choose.error||disconnect.error)&&<ErrorState error={(connect.error||choose.error||disconnect.error)!}/>}<Dialog open={confirm} onOpenChange={setConfirm}><DialogContent onCloseAutoFocus={restoreConnectionFocus}><DialogHeader><DialogTitle>{m.disconnect_google_9c7282()}</DialogTitle><DialogDescription>{m.this_site_will_stop_reading_7ddc37()}</DialogDescription></DialogHeader><div className="flex justify-end gap-2"><Button variant="ghost" onClick={()=>setConfirm(false)}>{m.cancel_2cd0f3()}</Button><Button variant="destructive" disabled={disconnect.isPending} onClick={()=>disconnect.mutate()}>{m.disconnect_a33f38()}</Button></div></DialogContent></Dialog><Dialog open={setup} onOpenChange={setSetup}><DialogContent onCloseAutoFocus={restoreConnectionFocus}><DialogHeader><DialogTitle>{m.set_up_google_authorization_8423f2()}</DialogTitle><DialogDescription>{m.once_a_team_administrator_configures_32c645()}</DialogDescription></DialogHeader><div className="space-y-4 text-sm leading-6"><p>{m.enable_the_search_console_api_49b14c()}</p><p>{m.add_this_redirect_uri_in_e5173b()}</p><code className="block break-all rounded bg-muted-surface p-3">{typeof window==='undefined'?'':window.location.origin}/api/integrations/google/callback</code><p className="text-muted-foreground">{m.save_the_team_configuration_to_37c1cb()}</p></div><Button asChild><Link to="/teams/$teamId/settings/$section" params={{teamId:site.teamId,section:"integrations"}}>{m.open_team_google_settings_4960f2()}</Link></Button></DialogContent></Dialog></div>
}
export function SeoPage({ site, selection, authorizationDenied }: { site: Site; selection: DateSelection; authorizationDenied?: boolean }) {
  const manageButton = useRef<HTMLButtonElement>(null);
  const [dimension, setDimension] = useState("query"), [search, setSearch] = useState(""), [offset, setOffset] = useState(0), [connection, setConnection] = useState(false), deferred = useDeferredValue(search);
  const status = useQuery({ queryKey: ["seo-status", site.id, site.canManage], queryFn: () => api<Status>(`/api/sites/${site.id}/seo/status`) });
  const range = useMemo(() => safeReportRange(selection, Date.now(), "America/Los_Angeles"), [selection.period, selection.from, selection.to]);
  const startDate = calendarDate(range.start, "America/Los_Angeles"), endDate = calendarDate(range.end - 1, "America/Los_Angeles");
  const overview = useQuery({
    queryKey: ["seo", site.id, "overview", startDate, endDate, status.data?.property],
    queryFn: () => api<Pick<SeoReport, "summary" | "trend" | "property" | "timezone">>(`/api/sites/${site.id}/seo/overview`, { startDate, endDate }),
    enabled: !!status.data?.property, retry: false,
  });
  const paths: Record<string, string> = { query: "queries", page: "pages", country: "countries", device: "devices" };
  const context = JSON.stringify([site.id, startDate, endDate, dimension, status.data?.property]);
  const query = useQuery({
    queryKey: ["seo", site.id, "breakdown", context, offset, deferred],
    queryFn: () => api<Pick<SeoReport, "rows" | "hasMore" | "property" | "timezone">>(`/api/sites/${site.id}/seo/${paths[dimension]}`, { startDate, endDate, offset, search: deferred }),
    enabled: !!status.data?.property,
    meta: { context },
    placeholderData: (previous, previousQuery) => previousQuery?.meta?.context === context ? previous : undefined,
    retry: false,
  });
  const metrics = [["clicks", m.clicks_105c78()], ["impressions", m.impressions_abacfc()], ["ctr", m.average_ctr_e2f0d2()], ["position", m.average_position_8b9894()]] as const;
  const labels = { query: m.queries_1f7f0d(), page: m.pages_452c7b(), country: m.countries_0cc659(), device: m.devices_e15064() };
  const rowTitle = labels[dimension as keyof typeof labels];
  return <section className="space-y-5">
    {authorizationDenied && <p role="status" className="rounded-md bg-muted-surface px-4 py-3 text-sm">{m.google_authorization_was_canceled_reconnect_75c8be()}</p>}
    <div className="flex items-start justify-between gap-3"><div><h1 className="text-2xl font-semibold">SEO</h1><p className="mt-1 text-sm text-muted-foreground">{m.google_search_performance_7c315e()}</p></div>{status.data?.property && site.canManage && <Button ref={manageButton} variant="outline" size="36" iconLeft={<Plug />} onClick={() => setConnection(true)}>{m.manage_connection_664a97()}</Button>}</div>
    {status.error ? <ErrorState error={status.error} /> : status.isPending ? <Skeleton className="h-96" /> : !status.data.property ? <div className="flex min-h-[450px] flex-col items-center justify-center py-10 text-center"><div className="mb-6 flex size-16 items-center justify-center rounded-full bg-muted-surface"><Search className="size-7" /></div><h2 className="text-lg font-semibold">{status.data.connected ? m.select_search_property_73710e() : m.connect_your_search_data_317b85()}</h2><p className="mb-6 mt-2 max-w-md text-sm leading-6 text-muted-foreground">{m.connect_google_search_console_to_411a05()}</p>{site.canManage ? <GoogleConnection site={site} /> : <p className="text-sm text-muted-foreground">{m.search_data_is_not_available_0f2e9c()}</p>}</div> : <>
      <Card className="gap-0 py-0"><CardContent className="p-5">
        {overview.error ? <ErrorState error={overview.error} retry={() => void overview.refetch()} /> : overview.isPending ? <Skeleton className="h-80" /> : <><div className="grid grid-cols-2 gap-5 sm:grid-cols-4">{metrics.map(([id, label]) => <div key={id}><p className="text-xs text-muted-foreground">{label}</p><p className="mt-2 text-2xl font-semibold tabular-nums">{id === "ctr" ? `${(overview.data.summary.ctr * 100).toFixed(1)}%` : id === "position" ? overview.data.summary.position.toFixed(1) : formatNumber(overview.data.summary[id])}</p></div>)}</div><div className="mt-6"><TrendChart metricLabel={m.clicks_105c78()} data={overview.data.trend.map(r => ({ date: r.keys![0]!, visitors: r.clicks, pageviews: 0, visits: 0, viewsPerVisit: null, bounceRate: null, visitDuration: null }))} /></div></>}
      </CardContent></Card>
      <Card className="gap-0 py-0"><CardContent className="p-5">
        <Tabs value={dimension} onValueChange={v => { setDimension(v); setOffset(0); setSearch(""); }}><TabsList className="mb-4 bg-transparent p-0">{Object.entries(labels).map(([id, label]) => <TabsTrigger key={id} value={id}>{label}</TabsTrigger>)}</TabsList></Tabs>
        <Input className="mb-3 h-9 max-w-xs" aria-label={m.search_value_ae41bc({ p0: rowTitle })} placeholder={m.search_value_8e2b14({ p0: rowTitle })} value={search} onChange={e => { setSearch(e.target.value); setOffset(0); }} />
        {query.error ? <ErrorState error={query.error} retry={() => void query.refetch()} /> : query.isPending ? <Skeleton className="h-64" /> : <>
          <DataTable minWidth={560} data={query.data.rows} label={m.search_performance_754a4b()} columns={[{ id: "name", header: rowTitle, cell: ({ row }) => <span className="break-all">{row.original.keys?.[0]}</span> }, ...metrics.map(([id, label]) => ({ accessorKey: id, enableSorting: false, header: label, size: 100, cell: ({ row }: { row: { original: SeoRow } }) => id === "ctr" ? `${(row.original.ctr * 100).toFixed(1)}%` : id === "position" ? row.original.position.toFixed(1) : formatNumber(row.original[id]) }))]} />
          <div className="mt-3 flex items-center justify-between text-xs text-muted-foreground"><span>{m.page_af50a0()} {offset / 50 + 1} {m.pages_top_results_returned_by_2bd116()}</span><div className="flex gap-2"><Button variant="ghost" size="icon-32" aria-label={m.previous_c9b9ae()} disabled={!offset || query.isFetching} onClick={() => setOffset(n => n - 50)}><ChevronLeft /></Button><Button variant="ghost" size="icon-32" aria-label={m.next_8a8542()} disabled={!query.data.hasMore || offset >= 25000 || query.isFetching} onClick={() => setOffset(n => n + 50)}><ChevronRight /></Button></div></div>
        </>}
      </CardContent></Card>
      <p className="text-xs leading-5 text-muted-foreground">{m.search_console_uses_us_pacific_1780eb()}</p>
    </>}
    <Dialog open={connection} onOpenChange={setConnection}><DialogContent onCloseAutoFocus={event => { event.preventDefault(); manageButton.current?.focus({ preventScroll: true }); }}><DialogHeader><DialogTitle>Google Search Console</DialogTitle><DialogDescription>{site.domain}</DialogDescription></DialogHeader><GoogleConnection site={site} onReady={() => setConnection(false)} /></DialogContent></Dialog>
  </section>;
}
