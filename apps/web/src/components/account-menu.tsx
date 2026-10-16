import { UserAvatar } from "./user-avatar";
import * as m from '@evumi/i18n/messages';
import { useEffect, useState } from 'react';
import { Link, useLocation } from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';
import { authClient } from '@evumi/auth/client';
import { Button } from '@evumi/ui/components/button';
import { Avatar, AvatarFallback } from '@evumi/ui/components/avatar';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent } from '@evumi/ui/components/dropdown-menu';
import { toast } from '@evumi/ui/components/sonner';
import { Check, LogOut, Moon, Sun, Settings2, UserRound, KeyRound, ShieldCheck, ChevronDown } from 'lucide-react';
import { getLocale } from '@evumi/i18n';
import { LanguageSubmenu } from './language-menu';
import type { Me } from '../lib/session';
function ThemeMenu() {
  const [dark,setDark]=useState(false);
  useEffect(()=>setDark(document.documentElement.classList.contains('dark')),[]);
  return <DropdownMenuSub><DropdownMenuSubTrigger className="evumi-menu-row"><Settings2 className="size-4 text-muted-foreground"/><span>{getLocale()==='en'?'Appearance':'外观'}</span></DropdownMenuSubTrigger><DropdownMenuSubContent className="w-44">{[false,true].map(value=><DropdownMenuItem key={String(value)} className="evumi-menu-row" role="menuitemradio" aria-checked={dark===value} data-current={dark===value} onSelect={()=>{document.documentElement.classList.toggle('dark',value);localStorage.setItem('evumi-theme',value?'dark':'light');setDark(value);}}>{value?<Moon/>:<Sun/>}<span>{getLocale()==='en'?(value?'Dark':'Light'):(value?'深色':'浅色')}</span>{dark===value?<Check className="text-primary"/>:<span/>}</DropdownMenuItem>)}</DropdownMenuSubContent></DropdownMenuSub>;
}
export function AccountMenu({me,teamId}:{me:Me;teamId?:string}) {
  const queryClient=useQueryClient(),pathname=useLocation({select:location=>location.pathname});
  const [signingOut,setSigningOut]=useState(false);
  const links=[{to:'/settings/profile' as const,label:m.account_settings(),icon:UserRound},...(me.isAdmin?[{to:'/settings/admin' as const,label:m.administration_8dd597(),icon:ShieldCheck}]:[])];
  return <DropdownMenu><DropdownMenuTrigger asChild><Button variant="ghost" className="h-10 gap-1 rounded-full px-1.5 data-[state=open]:bg-muted-surface" aria-label={m.account_menu_1d3d7f()}><UserAvatar user={me.user}/><ChevronDown aria-hidden className="size-3.5 text-muted-foreground"/></Button></DropdownMenuTrigger><DropdownMenuContent align="end" className="evumi-nav-menu">
    <DropdownMenuLabel className="px-2.5 py-2.5"><div className="truncate text-sm font-medium text-foreground">{me.user.name}</div><div className="mt-1 truncate text-xs font-normal text-muted-foreground" title={me.user.email}>{me.user.email}</div></DropdownMenuLabel>
    <DropdownMenuSeparator/>
    {links.map(({to,label,icon:Icon})=><DropdownMenuItem asChild key={to} className="evumi-menu-row"><Link to={to} search={to==='/settings/profile'?{team:teamId}:undefined} aria-current={(to==='/settings/profile'?['/settings/profile','/settings/security','/settings/api-keys'].includes(pathname):pathname.startsWith(to))?'page':undefined}><Icon/><span>{label}</span>{(to==='/settings/profile'?['/settings/profile','/settings/security','/settings/api-keys'].includes(pathname):pathname.startsWith(to))?<Check className="text-primary"/>:<span/>}</Link></DropdownMenuItem>)}
    <DropdownMenuSeparator/><LanguageSubmenu/><ThemeMenu/><DropdownMenuSeparator/>
    <DropdownMenuItem className="evumi-menu-row" disabled={signingOut} onSelect={async e=>{e.preventDefault();setSigningOut(true);try{const result=await authClient.signOut();if(result.error)throw new Error(result.error.message);queryClient.clear();window.location.assign('/sites');}catch{toast.error(m.operation_failed_please_try_again_e113c7());setSigningOut(false);}}}><LogOut/><span>{m.sign_out_3ab8cc()}</span><span/></DropdownMenuItem>
  </DropdownMenuContent></DropdownMenu>;
}
