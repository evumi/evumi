import { UserAvatar } from "../../components/user-avatar";
import * as m from '@evumi/i18n/messages';
import type { ReactNode } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import { ArrowLeft, UserRound, LockKeyhole, KeyRound } from 'lucide-react';
import { Button } from '@evumi/ui/components/button';
import { Avatar, AvatarFallback } from '@evumi/ui/components/avatar';
import { AppFrame } from '../../components/app-frame';
import type { Me } from '../../lib/session';
export function AccountSettingsLayout({me,teamId,section,children}:{me:Me;teamId?:string;section:'profile'|'security'|'api-keys';children:ReactNode}) {
 const navigate=useNavigate(),team=me.teams.find(t=>t.id===teamId)||me.teams[0];
 const items=[{id:'profile',to:'/settings/profile' as const,label:m.profile_b94d13(),icon:UserRound},{id:'security',to:'/settings/security' as const,label:m.security_nav(),icon:LockKeyhole},{id:'api-keys',to:'/settings/api-keys' as const,label:m.api_keys_5f600b(),icon:KeyRound}];
 return <AppFrame me={me} teamId={team?.id} onTeamChange={id=>void navigate({to:items.find(item=>item.id===section)!.to,search:{team:id}})}>
  <Link to="/sites" search={{team:team?.id}} className="inline-flex items-center gap-2 text-sm text-primary hover:underline"><ArrowLeft className="size-4"/>{m.back_to_sites_7f3b2c()}</Link>
  <div className="my-6 flex items-center gap-3 border-b border-border pb-6"><UserAvatar user={me.user} size={48}/><div className="min-w-0"><h1 className="text-2xl font-semibold tracking-tight">{m.account_settings()}</h1><p className="mt-1 truncate text-sm text-muted-foreground" title={me.user.email}>{me.user.email}</p></div></div>
  <div className="team-settings-layout"><nav aria-label={m.account_settings()} className="team-settings-nav">{items.map(({id,to,label,icon:Icon})=><Button asChild variant="ghost" key={id} className="team-settings-link"><Link to={to} search={{team:team?.id}} activeOptions={{exact:true}} aria-current={id===section?'page':undefined}><Icon className="size-4"/><span>{label}</span></Link></Button>)}</nav><div className="min-w-0 space-y-6">{children}</div></div>
 </AppFrame>;
}
