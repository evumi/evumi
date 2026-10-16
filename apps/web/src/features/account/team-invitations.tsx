import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import {toast} from '@evumi/ui/components/sonner';
import { copyText } from "../../lib/feedback";
import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { authClient } from '@evumi/auth/client';
import { Button } from '@evumi/ui/components/button';
import { Input } from '@evumi/ui/components/input';
import { Label } from '@evumi/ui/components/label';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter, DialogClose, DialogTrigger } from '@evumi/ui/components/dialog';
import { Skeleton } from '@evumi/ui/components/skeleton';
import { ErrorState } from '@evumi/ui';
import type { TeamRole } from '@evumi/shared';
import type { Me } from '../../lib/session';
import { AppFrame } from '../../components/app-frame';
import { Feedback, SettingsSection, SaveButton, message, unwrap } from './settings-shared';
import { RoleSelect, roleLabels } from './team-role';

export function TeamInvitations({team}:{team:Me['teams'][number]}) {
  const client=useQueryClient(),key=['team-invitations',team.id];
  const query=useQuery({queryKey:key,queryFn:async()=>unwrap(await authClient.organization.listInvitations({query:{organizationId:team.id}}))});
  const [email,setEmail]=useState(''),[role,setRole]=useState<TeamRole>('viewer'),[pending,setPending]=useState(false),[error,setError]=useState(''),[success,setSuccess]=useState('');
  const refresh=()=>client.invalidateQueries({queryKey:key});
  async function submit(e:FormEvent){e.preventDefault();if(pending)return;setPending(true);setError('');setSuccess('');try{unwrap(await authClient.organization.inviteMember({organizationId:team.id,email:email.trim(),role}));setEmail('');setSuccess(m.invitation_created_copy_the_link_157bf1());toast.success(m.invitation_created_copy_the_link_157bf1());await refresh();}catch(e){setError(message(e));toast.error(message(e));}finally{setPending(false);}}
  async function copy(id:string){try{await copyText(`${location.origin}/invitations/${encodeURIComponent(id)}`);setSuccess(m.invitation_link_copied_c2ecf9());setError('');}catch{setError(m.could_not_copy_automatically_retry_b02c0f());}}
  return <SettingsSection title={m.invite_member_addfc2()} description={m.create_an_email_bound_invitation_5828c3()}>
    <form onSubmit={submit} className="max-w-xl space-y-5"><div className="grid min-w-0 grid-cols-1 gap-5 sm:grid-cols-[minmax(0,1fr)_160px]"><div className="min-w-0 space-y-2"><Label className="block leading-5" htmlFor="invite-email">{m.email_730752()}</Label><Input className="h-10" id="invite-email" type="email" autoComplete="email" required maxLength={254} placeholder="name@example.com" value={email} onChange={e=>setEmail(e.target.value)} disabled={pending}/></div><div className="space-y-2"><Label className="block leading-5" htmlFor="invite-role">{m.role_c47b54()}</Label><RoleSelect className="h-10 w-full" id="invite-role" value={role} onChange={setRole} owner={team.role==='owner'} disabled={pending}/></div></div><Feedback error={error} success={success}/><SaveButton pending={pending}>{m.create_invitation_link_bd85d0()}</SaveButton></form>
    {query.error?<div className="mt-5"><ErrorState error={query.error} retry={()=>void query.refetch()}/></div>:query.isPending?<Skeleton className="mt-5 h-16"/>:<ul className="mt-5 divide-y divide-border">{query.data.filter(invite=>invite.status==='pending'&&new Date(invite.expiresAt).getTime()>Date.now()).map(invite=><li key={invite.id} className="flex flex-wrap items-center justify-between gap-3 py-4"><div className="min-w-0"><p className="break-all text-sm">{invite.email}</p><p className="mt-1 text-xs text-muted-foreground">{roleLabels[invite.role as TeamRole]||invite.role} · {new Date(invite.expiresAt).toLocaleString(getLocale())} {m.expires_1f29b7()}</p></div><div className="flex gap-2"><Button variant="outline" onClick={()=>void copy(invite.id)}>{m.copy_link_8e86f9()}</Button><CancelInvitation id={invite.id} email={invite.email} refresh={refresh}/></div></li>)}</ul>}
  </SettingsSection>;
}
function CancelInvitation({id,email,refresh}:{id:string;email:string;refresh:()=>Promise<unknown>}) {
  const [open,setOpen]=useState(false),[pending,setPending]=useState(false),[error,setError]=useState('');
  return <Dialog open={open} onOpenChange={v=>{if(!pending){setOpen(v);setError('');}}}><DialogTrigger asChild><Button variant="ghost">{m.revoke_926a50()}</Button></DialogTrigger><DialogContent><DialogHeader><DialogTitle>{m.revoke_invitation_30ce19()}</DialogTitle><DialogDescription>{m.invitation_revoke_summary({email})}</DialogDescription></DialogHeader><Feedback error={error}/><DialogFooter><DialogClose asChild><Button variant="outline" disabled={pending}>{m.cancel_2cd0f3()}</Button></DialogClose><Button variant="destructive" disabled={pending} onClick={async()=>{setPending(true);try{unwrap(await authClient.organization.cancelInvitation({invitationId:id}));toast.success(m.invitation_revoked_be1641());setOpen(false);await refresh();}catch(e){setError(message(e));toast.error(message(e));}finally{setPending(false);}}}>{m.revoke_invitation_30ce19()}</Button></DialogFooter></DialogContent></Dialog>;
}
export function InvitationPage({me,id}:{me:Me;id:string}) {
  const query=useQuery({queryKey:['invitation',id],queryFn:async()=>unwrap(await authClient.organization.getInvitation({query:{id}})),retry:false});
  const client=useQueryClient(),organizations=authClient.useListOrganizations(),navigate=useNavigate();
  const [pending,setPending]=useState(false),[error,setError]=useState('');
  return <AppFrame me={me}><div className="mx-auto max-w-lg"><SettingsSection title={m.join_team_c2bfab()} description={m.signed_in_as_value_5c8659({p0: me.user.email})}>
    {query.isPending?<Skeleton className="h-32"/>:query.error?<ErrorState error={query.error} retry={()=>void query.refetch()}/>:<div className="space-y-5"><p className="text-sm leading-6">{m.invitation_summary({team:query.data.organizationName,role:roleLabels[query.data.role as TeamRole]||query.data.role})}</p><Feedback error={error}/><Button disabled={pending} onClick={async()=>{setPending(true);setError('');try{unwrap(await authClient.organization.acceptInvitation({invitationId:id}));toast.success(m.joined_team_ad5d41());await organizations.refetch();await client.invalidateQueries({queryKey:['workspace']});void navigate({to:'/sites',search:{team:query.data.organizationId}});}catch(e){setError(message(e));toast.error(message(e));}finally{setPending(false);}}}>{m.accept_invitation_a34e26()}</Button></div>}
    <Button asChild variant="ghost" className="mt-4"><Link to="/sites">{m.back_to_sites_7f3b2c()}</Link></Button>
  </SettingsSection></div></AppFrame>;
}
