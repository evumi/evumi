import { teamSitesLocation } from "../../lib/team-sites";
import {useTableQuery} from "../../lib/table-query";
import { UserAvatar } from "../../components/user-avatar";
import * as m from "@evumi/i18n/messages";
import { DataTable, DataTablePagination } from '@evumi/data-table';
import { Avatar, AvatarFallback } from '@evumi/ui/components/avatar';
import {toast} from '@evumi/ui/components/sonner';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { teamSlugError } from '@evumi/shared';
import { localizeError } from '@evumi/i18n';
import { Link, useNavigate } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Trash2, Settings2, Users, Plug, Bell, Bot } from 'lucide-react';
import { authClient } from '@evumi/auth/client';
import { Button } from '@evumi/ui/components/button';
import { Input } from '@evumi/ui/components/input';
import { Label } from '@evumi/ui/components/label';
import { RoleSelect,roleLabels } from './team-role';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter, DialogClose, DialogTrigger } from '@evumi/ui/components/dialog';
import { Skeleton } from '@evumi/ui/components/skeleton';
import { ErrorState, EmptyState } from '@evumi/ui';
import type { TeamRole } from '@evumi/shared';
import { AppFrame } from '../../components/app-frame';
import { TeamAvatar } from '../../components/team-avatar';
import type { Me } from '../../lib/session';
import { Feedback, SettingsSection, SaveButton, message, unwrap } from './settings-shared';
import { TeamGoogle } from './team-google';
import { TeamIntegrations } from './team-integrations';
import { TeamInvitations } from './team-invitations';
import { TeamNotifications, TeamAgents } from './team-notifications';
import { TeamSecuritySection, TeamTwoFactorNotice, useTeamSecurity } from './team-two-factor';
import { TeamAiSection } from '../ask/team-ai-section';

export type TeamSettingsSection = 'general' | 'members' | 'integrations' | 'notifications' | 'agents';
export function TeamSettingsPage({me,teamId,section='general'}:{me:Me;teamId:string;section?:TeamSettingsSection}) {
  const navigate=useNavigate(),team=me.teams.find(t=>t.id===teamId),nav=useRef<HTMLElement>(null);
  // The phone nav scrolls horizontally; keep the current section visible.
  useEffect(()=>{nav.current?.querySelector('[aria-current="page"]')?.scrollIntoView({block:'nearest',inline:'nearest'});},[section]);
  return <AppFrame me={me} teamId={teamId} onTeamChange={id=>void navigate(section==='general'?{to:'/teams/$teamId/settings',params:{teamId:id}}:{to:'/teams/$teamId/settings/$section',params:{teamId:id,section}})}>
    <Link {...teamSitesLocation(team)} className="inline-flex items-center gap-2 text-sm text-primary hover:underline"><ArrowLeft className="size-4"/>{m.back_to_sites_7f3b2c()}</Link>
    <div className="my-6 flex items-center gap-3 border-b border-border pb-6">{team&&<TeamAvatar name={team.name} logo={team.logo} large/>}<div className="min-w-0"><h1 className="break-words text-2xl font-semibold tracking-tight">{m.team_settings_d44e0d()}</h1>{team&&<p className="mt-1 break-all text-sm text-muted-foreground">{team.name}</p>}</div></div>
    {team?.locked?<TeamTwoFactorNotice teamName={team.name}/>:!team||!['owner','admin'].includes(team.role)?<EmptyState title={m.team_administrator_access_required_c4598d()}>{m.only_this_team_s_owners_7f8208()}</EmptyState>:<div key={team.id} className="team-settings-layout">
      <nav ref={nav} aria-label={m.team_settings_d44e0d()} className="team-settings-nav">
        {[{id:'general',label:m.general_f3f905(),icon:Settings2},{id:'members',label:m.members_and_invitations(),icon:Users},{id:'integrations',label:m.integrations_4115d6(),icon:Plug},{id:'notifications',label:m.notifications_title(),icon:Bell},{id:'agents',label:m.notification_agents(),icon:Bot}].map(({id,label,icon:Icon})=><Button key={id} asChild variant="ghost" className="team-settings-link"><Link to={id==='general'?'/teams/$teamId/settings':'/teams/$teamId/settings/$section'} params={{teamId,...(id==='general'?{}:{section:id})}} search={{}} activeOptions={{exact:true}} aria-current={section===id?'page':undefined}><Icon className="size-4"/><span className={id==='members'?'hidden md:inline':undefined}>{label}</span>{id==='members'&&<span className="md:hidden">{m.members_nav()}</span>}</Link></Button>)}
      </nav>
      <div className="min-w-0 space-y-6">{section==='general'?<><TeamDetails team={team}/><TeamSecuritySection team={team}/><TeamAiSection team={team}/></>:section==='members'?<><TeamMembers me={me} team={team}/><TeamInvitations team={team}/></>:section==='notifications'?<TeamNotifications teamId={team.id} sites={me.sites.filter(s=>s.teamId===team.id)}/>:section==='agents'?<TeamAgents teamId={team.id}/>:<><TeamIntegrations teamId={team.id} sites={me.sites.filter(s=>s.teamId===team.id)}/><TeamGoogle teamId={team.id}/></>}</div>
    </div>}
  </AppFrame>;
}
function TeamDetails({team}:{team:Me['teams'][number]}) {
  const [slug,setSlug]=useState(team.slug);
  const [slugTouched,setSlugTouched]=useState(false),[slugServerError,setSlugServerError]=useState('');
  const slugInput=useRef<HTMLInputElement>(null);
  const slugIssue=teamSlugError(slug);
  const slugError=slugServerError||(slugTouched&&slugIssue?localizeError(slugIssue):'');
  const [name,setName]=useState(team.name),[logo,setLogo]=useState(team.logo||''),[pending,setPending]=useState(false),[error,setError]=useState(''),[success,setSuccess]=useState('');
  const organizations=authClient.useListOrganizations(),client=useQueryClient();
  useEffect(()=>{if(slugServerError&&!pending)slugInput.current?.focus();},[slugServerError,pending]);
  async function submit(e:FormEvent) {
    e.preventDefault();
    if(pending)return;
    setSlugTouched(true);setSlugServerError('');setError('');setSuccess('');
    if(slugIssue){slugInput.current?.focus();return;}
    setPending(true);
    try {
      const result=await authClient.organization.update({organizationId:team.id,data:{name:name.trim(),slug,logo:logo.trim()||null}});
      if(result.error&&/slug|team url/i.test(result.error.message||'')){
        const text=localizeError(result.error.message!);
        setSlugServerError(text);toast.error(text);return;
      }
      unwrap(result);
      await organizations.refetch();
      await client.invalidateQueries({queryKey:['workspace']});
      await client.invalidateQueries({queryKey:['team-route']});
      setName(name.trim());setLogo(logo.trim());
      setSuccess(m.team_settings_saved_5d9e6f());toast.success(m.team_settings_saved_5d9e6f());
    }catch(e){setError(message(e));toast.error(message(e));}
    finally{setPending(false);}
  }
  return <SettingsSection title={m.general_f3f905()} description={m.the_name_and_logo_appear_5ab207()}>
    <form onSubmit={submit} className="max-w-lg space-y-5">
      <div className="space-y-2"><Label htmlFor="team-name">{m.team_name_492fd0()}</Label><Input id="team-name" required maxLength={100} value={name} onChange={e=>setName(e.target.value)} disabled={pending}/></div>
      <div className="space-y-2">
        <Label htmlFor="team-slug">{m.team_url_slug()}</Label>
        <Input ref={slugInput} id="team-slug" maxLength={64} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={slug}
          onChange={e=>{setSlug(e.target.value);setSlugServerError('');setSuccess('');}}
          onBlur={()=>setSlugTouched(true)} disabled={pending} aria-invalid={!!slugError}
          aria-describedby={`team-slug-help${slugError?' team-slug-error':''}`}/>
        {slugError&&<p id="team-slug-error" role="alert" className="text-sm font-medium leading-6 text-destructive">{slugError}</p>}
        <p id="team-slug-help" className="text-sm leading-6 text-muted-foreground">{m.team_url_slug_help()}</p>
        <p className="break-all text-sm text-foreground">/{slug}/sites</p>
      </div>
      <div className="space-y-2"><Label htmlFor="team-logo">{m.team_logo_cc99a2()}</Label><div className="flex items-center gap-3"><TeamAvatar name={name||team.name} logo={logo} large/><Input id="team-logo" type="url" maxLength={2048} placeholder="https://example.com/logo.png" value={logo} onChange={e=>setLogo(e.target.value)} disabled={pending}/></div><p className="text-xs leading-5 text-muted-foreground">{m.use_an_https_image_url_e8e36a()}</p></div>
      <Feedback error={error} success={success}/><SaveButton pending={pending} disabled={!name.trim()}>{m.save_settings_c85502()}</SaveButton>
    </form>
  </SettingsSection>;
}
type Member={id:string;userId:string;role:string;user:{id:string;name:string;email:string;image?:string|null}};
function TeamMembers({me,team}:{me:Me;team:Me['teams'][number]}) {
  const {page,pageSize,offset,setPage}=useTableQuery(),client=useQueryClient();
  const key=['team-members',team.id,offset];
  const query=useQuery({queryKey:key,queryFn:async()=>unwrap(await authClient.organization.listMembers({query:{organizationId:team.id,limit:25,offset,sortBy:'createdAt',sortDirection:'asc'}}))});
  const security=useTeamSecurity(team.id);
  // The list of members without two-factor authentication is capped; beyond it a member's state is unknown.
  const unenrolled=security.data?new Set(security.data.membersWithoutTwoFactor):null,complete=!!security.data&&security.data.membersWithoutTwoFactor.length===security.data.membersWithoutTwoFactorCount;
  const refresh=async()=>{await client.invalidateQueries({queryKey:['team-members',team.id]});await client.invalidateQueries({queryKey:['team-security',team.id]});await client.invalidateQueries({queryKey:['workspace']});};
  return <SettingsSection id="members" title={m.team_members_2e6bfe()} description={m.administrators_manage_members_and_the_f0b0a7()}>
    {query.isPending?<Skeleton className="h-32"/>:query.error?<ErrorState error={query.error} retry={()=>void query.refetch()}/>:<>
      <DataTable data={query.data.members} label={m.team_members_2e6bfe()} enableSorting={false} minWidth={640} columns={[
        {id:'member',header:m.member_label(),cell:({row})=><div className="flex min-w-0 items-center gap-3"><UserAvatar user={row.original.user}/><div className="min-w-0"><p className="truncate font-medium" title={row.original.user.name}>{row.original.user.name}{row.original.userId===me.user.id&&<span className="ml-2 text-xs font-normal text-muted-foreground">{m.you_a0c771()}</span>}</p><p className="mt-1 truncate text-xs text-muted-foreground" title={row.original.user.email}>{row.original.user.email}</p></div></div>},
        {id:'role',header:m.role_c47b54(),size:200,meta:{align:'left'},cell:({row})=><MemberControl key={row.original.id+row.original.role} kind="role" member={row.original} team={team} self={row.original.userId===me.user.id} refresh={refresh}/>},
        {id:'twoFactor',header:m.team_two_factor_column(),size:120,meta:{align:'left'},cell:({row})=>{
          const off=unenrolled?.has(row.original.userId);
          if(!unenrolled||(!off&&!complete))return <span className="text-muted-foreground">—</span>;
          return <span className="inline-flex items-center gap-2 whitespace-nowrap text-sm"><span aria-hidden className={`size-2 shrink-0 rounded-full ${off?'bg-muted-foreground/50':'bg-success'}`}/>{off?m.team_two_factor_member_off():m.team_two_factor_member_on()}</span>;
        }},
        {id:'actions',header:m.actions_label(),size:80,cell:({row})=><MemberControl kind="remove" member={row.original} team={team} self={row.original.userId===me.user.id} refresh={refresh}/>},
      ]}/>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground"><span>{m.total_76e547()} {query.data.total}</span><DataTablePagination page={page} pageSize={pageSize} total={query.data.total} onPageChange={value=>void setPage(value)} pending={query.isFetching}/></div>
    </>}
  </SettingsSection>;
}
function MemberControl({kind,member,team,self,refresh}:{kind:'role'|'remove';member:Member;team:Me['teams'][number];self:boolean;refresh:()=>Promise<void>}) {
  const [role,setRole]=useState(member.role),[pending,setPending]=useState(false),[error,setError]=useState(''),[open,setOpen]=useState(false);
  const editable=!self&&(team.role==='owner'||member.role!=='owner');
  async function change(remove=false){if(pending)return;setPending(true);setError('');try{if(remove){unwrap(await authClient.organization.removeMember({organizationId:team.id,memberIdOrEmail:member.id}));toast.success(m.member_removed_73f05f());}else{unwrap(await authClient.organization.updateMemberRole({organizationId:team.id,memberId:member.id,role:role as TeamRole}));toast.success(m.member_role_saved_f6eaec());}setOpen(false);await refresh();}catch(e){setError(message(e));toast.error(message(e));}finally{setPending(false);}}
  if(kind==='role')return editable?<div className="space-y-2"><div className="flex items-center gap-2"><RoleSelect value={role} onChange={setRole} owner={team.role==='owner'} disabled={pending}/>{role!==member.role&&<Button size="sm" variant="outline" disabled={pending} onClick={()=>void change()}>{m.save_a3030b()}</Button>}</div><Feedback error={error}/></div>:<span className="inline-flex rounded-sm bg-muted-surface px-2 py-1 text-xs font-medium">{roleLabels[member.role as TeamRole]||member.role}</span>;
  if(!editable)return <span className="text-muted-foreground">—</span>;
  return <Dialog open={open} onOpenChange={value=>{if(!pending){setOpen(value);setError('');}}}><DialogTrigger asChild><Button variant="ghost" size="icon-32" aria-label={m.remove_value_912bb1({p0:member.user.name})}><Trash2 className="size-4"/></Button></DialogTrigger><DialogContent><DialogHeader><DialogTitle>{m.remove_team_member_023513()}</DialogTitle><DialogDescription>{m.remove_member_description({email:member.user.email})}</DialogDescription></DialogHeader><Feedback error={error}/><DialogFooter><DialogClose asChild><Button variant="outline" disabled={pending}>{m.cancel_2cd0f3()}</Button></DialogClose><Button variant="destructive" disabled={pending} onClick={()=>void change(true)}>{m.confirm_removal_ee7dea()}</Button></DialogFooter></DialogContent></Dialog>;
}
