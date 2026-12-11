import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import {toast} from '@evumi/ui/components/sonner';
import { copyText } from "../../lib/feedback";
import { useState, useRef, type FormEvent } from 'react';
import { Link } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Check, Copy, KeyRound, LoaderCircle, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { Button } from '@evumi/ui/components/button';
import { Input } from '@evumi/ui/components/input';
import { Label } from '@evumi/ui/components/label';
import { Checkbox } from '@evumi/ui/components/checkbox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@evumi/ui/components/select';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter, DialogClose, DialogTrigger } from '@evumi/ui/components/dialog';
import { Skeleton } from '@evumi/ui/components/skeleton';
import { EmptyState, ErrorState } from '@evumi/ui';
import { AccountSettingsLayout } from './account-settings-layout';
import { api } from '../../lib/api';
import { ApiReference } from './api-reference';
import { TeamTwoFactorNotice } from './team-two-factor';
import type { Me } from '../../lib/session';
type ApiKey={kind:'stats'|'sites'|'crawls';id:string;userId:string;name:string;prefix:string;siteIds:string[]|null;createdAt:number;expiresAt:number|null;revokedAt:number|null;lastUsedAt:number|null};
const date=(at:number|null)=>at===null?m.never_used_458529():new Date(at).toLocaleDateString(getLocale());
export function ApiKeysPage({me,teamId}:{me:Me;teamId?:string}){
 const team=teamId?me.teams.find(t=>t.id===teamId):me.teams[0];
 return <AccountSettingsLayout me={me} teamId={team?.id} section="api-keys">
  <div><h2 id="api-key-title" tabIndex={-1} className="text-base font-semibold">{m.api_keys_5f600b()}</h2><p className="mt-2 text-sm leading-6 text-muted-foreground">{team?.name||m.current_team_8de817()} {m.read_analytics_or_manage_site_6985b7()}</p></div>
  {team?.locked?<TeamTwoFactorNotice teamName={team.name}/>:team?<KeyList key={team.id} me={me} team={team}/>:<EmptyState title={m.no_teams_available_6da431()}>{m.join_a_team_to_manage_a37ddd()}</EmptyState>}
 </AccountSettingsLayout>;
}
function KeyList({me,team}:{me:Me;team:Me['teams'][number]}){
 const queryClient=useQueryClient(),key=['api-keys',team.id],base=`/api/teams/${team.id}/api-keys`;
 const query=useQuery({queryKey:key,queryFn:()=>api<ApiKey[]>(base)});
 const canCreate=['owner','admin','editor'].includes(team.role);
 const sites=me.sites.filter(s=>s.teamId===team.id);
 const refresh=()=>{void queryClient.invalidateQueries({queryKey:key});};
 return <>
  <div className="my-6 flex flex-wrap items-center justify-between gap-4"><p className="flex items-center gap-2 text-sm text-muted-foreground"><ShieldCheck className="size-4 shrink-0"/>{m.ui_600_requests_per_key_per_26005d()}</p>{canCreate&&<CreateKey base={base} sites={sites} teamName={team.name} canManage={['owner','admin'].includes(team.role)} onCreated={refresh}/>}</div>
  {!canCreate&&<p className="mb-5 text-sm text-muted-foreground">{m.team_owners_administrators_and_editors_7dc30d()}</p>}
  {query.isPending?<Skeleton className="h-40 w-full"/>:query.error?<ErrorState error={query.error} retry={()=>{void query.refetch();}}/>:!query.data?.length?<div className="rounded-md bg-card px-5"><EmptyState title={m.no_api_keys_yet_6c0086()}>{m.create_a_key_to_connect_63c852()}</EmptyState></div>:<ul className="divide-y divide-border rounded-md bg-card px-5 sm:px-6">{query.data.map(item=>{
    const inactive=item.revokedAt!==null||item.expiresAt!==null&&item.expiresAt<=Date.now();
    const scope=item.siteIds?item.siteIds.map(id=>sites.find(s=>s.id===id)?.domain||m.removed_site_2bd695()).join(', '):m.all_team_sites_including_future_42d4f2();
    return <li key={item.id} className="flex flex-col gap-3 py-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6"><div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-x-3 gap-y-1"><h2 className="break-all text-sm font-medium">{item.name}</h2><span className={`text-xs ${inactive?'text-muted-foreground':'text-success'}`}>{item.revokedAt?m.revoked_fef96e():inactive?m.expired_2fe0e3():m.active_4d99c9()}</span></div><p className="mt-1.5 break-all font-mono text-xs text-muted-foreground">{item.prefix}…</p><p className="mt-2 break-all text-sm text-muted-foreground">{item.kind==='sites'?m.sites_api_site_management_and_4008b4():item.kind==='crawls'?m.crawler_key_option():m.stats_api_read_only_analytics_71f277()}<span className="mx-2">·</span>{scope}</p><p className="mt-2 text-xs leading-5 text-muted-foreground">{m.created_dc4d66()} {date(item.createdAt)}<span className="mx-2">·</span>{m.last_used_5be4a4()}{date(item.lastUsedAt)}<span className="mx-2">·</span>{item.expiresAt?m.expires_value_8d56f7({p0: date(item.expiresAt)}):m.no_expiry_824fe2()}</p></div>{!inactive&&<RevokeKey base={base} item={item} onRevoked={refresh}/>}</li>;
  })}</ul>}
  <ApiReference sites={sites}/>
 </>;
}
function CreateKey({base,sites,teamName,canManage,onCreated}:{base:string;sites:Me['sites'];teamName:string;canManage:boolean;onCreated:()=>void}){
 const [kind,setKind]=useState('stats');
 const [open,setOpen]=useState(false),[name,setName]=useState(''),[scope,setScope]=useState('all'),[selected,setSelected]=useState<string[]>([]),[expiry,setExpiry]=useState('90');
 const [pending,setPending]=useState(false),[error,setError]=useState(''),[token,setToken]=useState(''),[copied,setCopied]=useState(false);
 function changeOpen(value:boolean){if(pending)return;setOpen(value);if(!value){setToken('');setName('');setKind('stats');setSelected([]);setScope('all');setExpiry('90');setError('');setCopied(false);}}
 async function submit(event:FormEvent){event.preventDefault();if(pending)return;setPending(true);setError('');try{const created=await api<{token:string}>(base,{name,kind,siteIds:scope==='all'?null:selected,expiresAt:expiry==='never'?null:Date.now()+Number(expiry)*86400000});setToken(created.token);toast.success(m.key_created_store_it_securely_ea53b1());onCreated();}catch(e){setError(e instanceof Error?e.message:m.could_not_create_the_key_2bd59c());toast.error(m.creation_failed_check_the_form_b13b9d());}finally{setPending(false);}}
 return <Dialog open={open} onOpenChange={changeOpen}><DialogTrigger asChild><Button id="api-key-create" iconLeft={<Plus/>}>{m.create_key_ea1058()}</Button></DialogTrigger><DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto"><DialogHeader><DialogTitle>{token?m.save_your_api_key_adce78():m.create_api_key_6b02e6()}</DialogTitle><DialogDescription>{token?m.the_full_key_is_shown_411abf():m.choose_permissions_and_site_scope_1bbf9e({p0: teamName})}</DialogDescription></DialogHeader>
  {token?<div className="space-y-5"><div className="rounded-md bg-muted/60 p-4"><code className="block break-all text-sm leading-6" aria-label={m.new_key_d94337()}>{token}</code></div><Button variant="outline" iconLeft={copied?<Check/>:<Copy/>} onClick={async()=>{try{await copyText(token);setCopied(true);setError('');}catch{setError(m.could_not_copy_automatically_select_3f2627());}}}>{copied?m.copied_8f6f8d():m.copy_key_d22d5f()}</Button>{error&&<p role="alert" className="text-sm text-destructive">{error}</p>}<DialogFooter><DialogClose asChild><Button>{m.saved_close_058697()}</Button></DialogClose></DialogFooter></div>:<form onSubmit={submit} className="space-y-5"><div className="space-y-2"><Label htmlFor="api-key-name">{m.name_d44e9b()}</Label><Input id="api-key-name" value={name} onChange={e=>setName(e.target.value)} placeholder={m.for_example_weekly_analytics_report_76c8b5()} required maxLength={100} disabled={pending} autoComplete="off"/></div><div className="space-y-2"><Label htmlFor="api-key-kind">{m.permissions_93f0f3()}</Label><Select value={kind} onValueChange={setKind} disabled={pending}><SelectTrigger id="api-key-kind" className="w-full"><SelectValue/></SelectTrigger><SelectContent><SelectItem value="stats">{m.stats_api_read_only_analytics_71f277()}</SelectItem>{canManage&&<SelectItem value="sites">{m.sites_api_site_management_and_4008b4()}</SelectItem>}<SelectItem value="crawls">{m.crawler_key_option()}</SelectItem></SelectContent></Select><p className="text-xs leading-5 text-muted-foreground">{kind==='sites'?m.create_and_update_sites_and_5b9690():kind==='crawls'?m.crawler_key_help():m.read_analytics_sites_and_goals_bbc370()}</p></div><div className="space-y-2"><Label htmlFor="api-key-scope">{m.site_scope_d7840a()}</Label><Select value={scope} onValueChange={setScope} disabled={pending}><SelectTrigger id="api-key-scope" className="w-full"><SelectValue/></SelectTrigger><SelectContent><SelectItem value="all">{m.all_team_sites_087498()}</SelectItem><SelectItem value="selected" disabled={!sites.length}>{m.selected_sites_only_b972e8()}</SelectItem></SelectContent></Select>{scope==='all'?<p className="text-xs leading-5 text-muted-foreground">{m.includes_sites_added_to_this_ad1196()}</p>:<div className="max-h-40 overflow-y-auto">{sites.map(site=><label key={site.id} className="flex min-h-11 cursor-pointer items-center gap-3 py-2 text-sm"><Checkbox disabled={pending} checked={selected.includes(site.id)} onCheckedChange={checked=>setSelected(old=>checked?[...old,site.id]:old.filter(id=>id!==site.id))}/><span className="min-w-0 break-all">{site.domain}</span></label>)}</div>}</div><div className="space-y-2"><Label htmlFor="api-key-expiry">{m.expiration_9c2a28()}</Label><Select value={expiry} onValueChange={setExpiry} disabled={pending}><SelectTrigger id="api-key-expiry" className="w-full"><SelectValue/></SelectTrigger><SelectContent><SelectItem value="30">{m.ui_30_days_84ad29()}</SelectItem><SelectItem value="90">{m.ui_90_days_cb82f4()}</SelectItem><SelectItem value="365">{m.ui_1_year_4926e5()}</SelectItem><SelectItem value="never">{m.no_expiry_824fe2()}</SelectItem></SelectContent></Select></div>{error&&<p role="alert" className="text-sm text-destructive">{error}</p>}<DialogFooter><DialogClose asChild><Button type="button" variant="outline" disabled={pending}>{m.cancel_2cd0f3()}</Button></DialogClose><Button type="submit" aria-busy={pending} disabled={pending||!name.trim()||scope==='selected'&&!selected.length} iconLeft={pending?<LoaderCircle className="animate-spin"/>:<KeyRound/>}>{m.create_key_ea1058()}</Button></DialogFooter></form>}
 </DialogContent></Dialog>;
}
function RevokeKey({base,item,onRevoked}:{base:string;item:ApiKey;onRevoked:()=>void}){
 const [open,setOpen]=useState(false),[pending,setPending]=useState(false),[error,setError]=useState(''),revoked=useRef(false);
 return <Dialog open={open} onOpenChange={value=>{if(!pending){setOpen(value);setError('');}}}><DialogTrigger asChild><Button variant="ghost" className="self-start text-muted-foreground hover:text-destructive sm:self-auto" iconLeft={<Trash2/>}>{m.revoke_926a50()}</Button></DialogTrigger><DialogContent onCloseAutoFocus={event=>{if(revoked.current){event.preventDefault();(document.getElementById("api-key-create")||document.getElementById("api-key-title"))?.focus();}}}><DialogHeader><DialogTitle>{m.revoke_api_key_2bebbe()}</DialogTitle><DialogDescription className="break-words">{m.revoke_fe1a33()}{item.name}{m.requests_using_this_key_will_99ffbf()}</DialogDescription></DialogHeader>{error&&<p role="alert" className="text-sm text-destructive">{error}</p>}<DialogFooter><DialogClose asChild><Button variant="outline" disabled={pending}>{m.cancel_2cd0f3()}</Button></DialogClose><Button variant="destructive" aria-busy={pending} disabled={pending} iconLeft={pending?<LoaderCircle className="animate-spin"/>:undefined} onClick={async()=>{setPending(true);setError('');try{await api(base+'/'+item.id,undefined,'DELETE');toast.success(m.key_revoked_0e9bb9());revoked.current=true;setOpen(false);onRevoked();}catch(e){setError(e instanceof Error?e.message:m.could_not_revoke_the_key_ea519a());toast.error(m.could_not_revoke_the_key_ea519a());}finally{setPending(false);}}}>{m.revoke_key_9585b9()}</Button></DialogFooter></DialogContent></Dialog>;
}
