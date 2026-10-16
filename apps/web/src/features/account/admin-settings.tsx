import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import {useEffect,useState,type FormEvent} from 'react';
import {useTableQuery} from '../../lib/table-query';
import { Link } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Users, Building2, Globe, Mail } from 'lucide-react';
import { DataTable,DataTablePagination } from '@evumi/data-table';
import { Button } from '@evumi/ui/components/button';
import { Input } from '@evumi/ui/components/input';
import { Tabs,TabsList,TabsTrigger } from '@evumi/ui/components/tabs';
import { Skeleton } from '@evumi/ui/components/skeleton';
import { EmptyState,ErrorState,formatNumber } from '@evumi/ui';
import { AppFrame } from '../../components/app-frame';
import { api } from '../../lib/api';
import type { Me } from '../../lib/session';
import { SettingsSection } from './settings-shared';
import {AdminEmailSettings} from './admin-email-settings';
type Kind='users'|'teams'|'sites';
type Row={id:string;name:string;email?:string;verified?:number;isAdmin?:number;domain?:string;team?:string;timezone?:string;isPublic?:number;members?:number;sites?:number;createdAt:number};
type Result={summary:{users:number;teams:number;sites:number;publicSites:number};rows:Row[];total:number;hasMore:boolean};
export function AdminSettingsPage({me,kind='users'}:{me:Me;kind?:Kind|'email'}) {
 const items=[{id:'users',label:m.users_0d0e1a(),icon:Users},{id:'teams',label:m.teams_acdf17(),icon:Building2},{id:'sites',label:m.site_a59fe6(),icon:Globe},{id:'email',label:m.admin_email_title(),icon:Mail}];
 return <AppFrame me={me}><Link to="/sites" className="inline-flex items-center gap-2 text-sm text-primary hover:underline"><ArrowLeft className="size-4"/>{m.back_to_sites_7f3b2c()}</Link><h1 className="my-6 border-b border-border pb-6 text-2xl font-semibold">{m.administration_8dd597()}</h1>{me.isAdmin?<div className="team-settings-layout"><nav aria-label={m.administration_8dd597()} className="team-settings-nav">{items.map(({id,label,icon:Icon})=><Button asChild key={id} variant="ghost" className="team-settings-link"><Link to={id==='users'?'/settings/admin':'/settings/admin/$section'} params={id==='users'?{}:{section:id}} search={{}} activeOptions={{exact:true}} aria-current={id===kind?'page':undefined}><Icon className="size-4"/><span>{label}</span></Link></Button>)}</nav>{kind==='email'?<AdminEmailSettings/>:<AdminOverview key={kind} kind={kind}/>}</div>:<EmptyState title={m.instance_administrator_access_required_c879af()}>{m.only_instance_administrators_can_access_e13110()}</EmptyState>}</AppFrame>;
}
function AdminOverview({kind}:{kind:Kind}){
  const {page,pageSize,offset,search,setSearch,setPage}=useTableQuery();
  const [draft,setDraft]=useState(search);
  useEffect(()=>setDraft(search),[search]);
  function submit(event:FormEvent){event.preventDefault();void setSearch(draft.trim());}
  const query=useQuery({queryKey:['instance-admin',kind,search,offset],queryFn:()=>api<Result>(`/api/admin/overview?${new URLSearchParams({kind,search,offset:String(offset),limit:'25'})}`),retry:false});
  const columns=[
    {accessorKey:kind==='sites'?'domain':'name',header:kind==='users'?m.users_0d0e1a():kind==='teams'?m.teams_acdf17():m.site_a59fe6(),cell:({row}:{row:{original:Row}})=><div className="min-w-40 py-2"><p className="break-all text-sm font-medium">{kind==='sites'?row.original.domain:row.original.name}</p><p className="mt-1 break-all text-xs text-muted-foreground">{kind==='users'?row.original.email:kind==='sites'?row.original.team:row.original.id}</p></div>},
    ...(kind==='sites'?[{accessorKey:'timezone',size:160,meta:{align:'left' as const},header:m.timezone_b5d72c()},{accessorKey:'isPublic',header:m.visibility_7e228d(),cell:({row}:{row:{original:Row}})=>row.original.isPublic?m.public_7a73ba():m.private_94df45()}]:[{accessorKey:'members',header:kind==='users'?m.team_f8e93c():m.members_6e6d6d()},{accessorKey:'sites',header:m.site_a59fe6()}]),
    ...(kind==='users'?[{id:'status',size:150,meta:{align:'left' as const},header:m.account_status_0099e9(),cell:({row}:{row:{original:Row}})=>row.original.isAdmin?m.instance_administrator_56891d():row.original.verified?m.email_verified_43ab72():m.email_unverified_b24294()}]:[]),
    {accessorKey:'createdAt',size:120,header:m.created_07ec86(),cell:({row}:{row:{original:Row}})=>new Date(row.original.createdAt).toLocaleDateString(getLocale())},
  ];
  return <div className="min-w-0 space-y-6">{query.data&&<div className="grid grid-cols-2 gap-4 sm:grid-cols-4">{(['users','teams','sites','publicSites'] as const).map(key=><div key={key} className="rounded-md bg-card p-5"><p className="text-xs text-muted-foreground">{{users:m.users_0d0e1a(),teams:m.teams_acdf17(),sites:m.site_a59fe6(),publicSites:m.public_sites_6755b8()}[key]}</p><p className="mt-2 text-2xl font-semibold tabular-nums">{formatNumber(query.data.summary[key])}</p></div>)}</div>}<SettingsSection title={m.instance_overview_1ba9dd()} description={m.view_basic_account_team_and_6e8eb2()}><form onSubmit={submit} className="my-5 flex max-w-lg items-center gap-2"><Input aria-label={m.search_instance_data_04efc3()} placeholder={kind==='users'?m.search_name_or_email_b0caa0():kind==='teams'?m.search_team_name_or_id_9acb09():m.search_domain_or_team_name_58717b()} value={draft} maxLength={200} onChange={e=>setDraft(e.target.value)}/><Button type="submit" variant="outline">{m.search_table()}</Button></form>{query.error?<ErrorState error={query.error} retry={()=>void query.refetch()}/>:query.isPending?<Skeleton className="h-64"/>:<DataTable data={query.data.rows} columns={columns} enableSorting={false} minWidth={kind==='users'?680:580} label={m.instance_data_06c171()}/>}<div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4"><span className="text-xs text-muted-foreground">{query.data?m.value_records_3a517c({p0: query.data.total}):m.loading_f020e4()}</span>{query.data&&<DataTablePagination page={page} pageSize={pageSize} total={query.data.total} onPageChange={value=>void setPage(value)} pending={query.isFetching}/>}</div></SettingsSection></div>;
}
