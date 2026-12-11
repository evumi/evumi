import { defaultUserAvatar, parseUserAvatar, serializeUserAvatar } from "@evumi/shared";
import { AvatarPicker } from "./avatar-picker";
import * as m from "@evumi/i18n/messages";
import {flashSuccess} from '../../lib/feedback';
import {toast} from '@evumi/ui/components/sonner';
import { useState, useEffect, type FormEvent, type ComponentProps } from 'react';
import { Link } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Eye, EyeOff } from 'lucide-react';
import { authClient } from '@evumi/auth/client';
import { Button } from '@evumi/ui/components/button';
import { Input } from '@evumi/ui/components/input';
import { Label } from '@evumi/ui/components/label';
import type { Me } from '../../lib/session';
import { api } from '../../lib/api';
import { AccountSettingsLayout } from './account-settings-layout';
import { TwoFactorSettings } from './two-factor-settings';
import { SignInMethods, usePublicConfig } from './sign-in-methods';
import { Feedback, SettingsSection, SaveButton, message, unwrap } from './settings-shared';

export function ProfileSettingsPage({me,teamId,section='profile'}:{me:Me;teamId?:string;section?:'profile'|'security'}) {
  const config=usePublicConfig();
  return <AccountSettingsLayout me={me} teamId={teamId} section={section}>{section==='profile'?<Profile me={me}/>:<><SignInMethods me={me}/>{!config.data?.sso?.only&&<Password me={me}/>}<TwoFactorSettings me={me}/></>}</AccountSettingsLayout>;
}
function Profile({me}:{me:Me}) {
  const [name,setName]=useState(me.user.name),[pending,setPending]=useState(false),[error,setError]=useState(''),[success,setSuccess]=useState('');
  const session=authClient.useSession();
  const [avatar,setAvatar]=useState(()=>parseUserAvatar(me.user.image)||defaultUserAvatar(me.user.id));
  async function submit(e:FormEvent){e.preventDefault();if(pending)return;setPending(true);setError('');setSuccess('');try{unwrap(await authClient.updateUser({name:name.trim(),image:serializeUserAvatar(avatar)}));await session.refetch();setSuccess(m.profile_saved_23a72f());toast.success(m.profile_saved_23a72f());}catch(e){setError(message(e));toast.error(message(e));}finally{setPending(false);}}
  return <SettingsSection title={m.profile_b94d13()} description={m.this_name_appears_in_the_d88594()}><form onSubmit={submit} className="max-w-lg space-y-5"><AvatarPicker value={avatar} onChange={setAvatar} disabled={pending}/><div className="space-y-2"><Label htmlFor="profile-name">{m.display_name_a98585()}</Label><Input id="profile-name" required maxLength={100} autoComplete="name" value={name} onChange={e=>setName(e.target.value)} disabled={pending}/></div><div className="space-y-2"><Label htmlFor="profile-email">{m.sign_in_email_a9eaab()}</Label><Input id="profile-email" type="email" value={me.user.email} readOnly/><p className="text-xs text-muted-foreground">{m.used_for_sign_in_verification_3293c0()}</p></div><Feedback error={error} success={success}/><SaveButton pending={pending} disabled={!name.trim()}>{m.save_profile_c0a70f()}</SaveButton></form></SettingsSection>;
}
function Password({me}:{me:Me}) {
  const config=useQuery({queryKey:['public-config'],queryFn:()=>api<{emailOtp:boolean}>('/api/public-config')});
  const [mode,setMode]=useState<'password'|'email'>('password'),[current,setCurrent]=useState(''),[password,setPassword]=useState(''),[confirm,setConfirm]=useState(''),[otp,setOtp]=useState(''),[sent,setSent]=useState(false),[cooldown,setCooldown]=useState(0),[pending,setPending]=useState(false),[error,setError]=useState(''),[success,setSuccess]=useState('');
  useEffect(()=>{if(!cooldown)return;const timer=setTimeout(()=>setCooldown(v=>v-1),1000);return()=>clearTimeout(timer);},[cooldown]);
  async function send(){if(pending||cooldown)return;setPending(true);setError('');setSuccess('');try{unwrap(await authClient.emailOtp.requestPasswordReset({email:me.user.email}));setSent(true);setCooldown(60);setSuccess(m.a_code_was_sent_to_66864e());toast.success(m.a_code_was_sent_to_66864e());}catch(e){setError(message(e));toast.error(message(e));}finally{setPending(false);}}
  async function submit(e:FormEvent){e.preventDefault();if(pending)return;setError('');setSuccess('');if(password!==confirm){setError(m.the_new_passwords_do_not_c5575a());return;}setPending(true);try{if(mode==='email'){unwrap(await authClient.emailOtp.resetPassword({email:me.user.email,otp,password}));flashSuccess(m.password_set_please_sign_in_12c707());window.location.assign('/login');return;}unwrap(await authClient.changePassword({currentPassword:current,newPassword:password,revokeOtherSessions:true}));setCurrent('');setPassword('');setConfirm('');setSuccess(m.password_changed_other_devices_have_52fe68());toast.success(m.password_changed_other_devices_have_52fe68());}catch(e){setError(message(e));toast.error(message(e));}finally{setPending(false);}}
  return <SettingsSection title={m.password_and_security_cb3718()} description={mode==='email'?m.verify_your_email_to_set_adb2f0():m.changing_your_password_signs_out_6428a8()}>
    {config.data?.emailOtp&&<div className="mb-5 flex flex-wrap gap-2"><Button variant={mode==='password'?'secondary':'ghost'} aria-pressed={mode==='password'} disabled={pending} onClick={()=>{setMode('password');setError('');setSuccess('');}}>{m.use_current_password_db4f96()}</Button><Button variant={mode==='email'?'secondary':'ghost'} aria-pressed={mode==='email'} disabled={pending} onClick={()=>{setMode('email');setError('');setSuccess('');}}>{m.verify_by_email_91b891()}</Button></div>}
    <form onSubmit={submit} className="max-w-lg space-y-5">{mode==='password'?<div className="space-y-2"><Label htmlFor="current-password">{m.current_password_a114cf()}</Label><PasswordInput id="current-password" autoComplete="current-password" required value={current} onChange={e=>setCurrent(e.target.value)} disabled={pending}/></div>:<div className="space-y-2"><Label htmlFor="password-otp">{m.email_verification_code_3acdd1()}</Label><div className="flex flex-wrap gap-2"><Input id="password-otp" className="min-w-0 flex-1 basis-36" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code" required placeholder={m.ui_6_digit_code_f0b7e0()} value={otp} onChange={e=>setOtp(e.target.value.replace(/\D/g,''))} disabled={pending}/><Button type="button" variant="outline" disabled={pending||cooldown>0} onClick={()=>void send()}>{cooldown?m.resend_in_values_11763f({p0: cooldown}):sent?m.resend_9287ac():m.send_code_4656fe()}</Button></div></div>}
    <div className="space-y-2"><Label htmlFor="new-password">{m.new_password_515e9c()}</Label><PasswordInput id="new-password" autoComplete="new-password" minLength={12} maxLength={128} required value={password} onChange={e=>setPassword(e.target.value)} disabled={pending}/><p className="text-xs text-muted-foreground">{m.at_least_12_characters_b40916()}</p></div><div className="space-y-2"><Label htmlFor="confirm-password">{m.confirm_new_password_6fde05()}</Label><PasswordInput id="confirm-password" autoComplete="new-password" minLength={12} maxLength={128} required value={confirm} onChange={e=>setConfirm(e.target.value)} disabled={pending}/></div><Feedback error={error} success={success}/><SaveButton pending={pending} disabled={mode==='email'&&!sent}>{mode==='email'?m.verify_and_set_password_ff19fc():m.change_password_08d008()}</SaveButton></form>
  </SettingsSection>;
}

function PasswordInput(props: ComponentProps<typeof Input>) {
  const [visible, setVisible] = useState(false);
  return <div className="relative"><Input {...props} type={visible ? 'text' : 'password'} className="pr-12"/><Button type="button" variant="ghost" size="icon" className="absolute right-0 top-0 size-11" disabled={props.disabled} aria-label={visible ? m.hide_password_dd1d07() : m.show_password_ffe21a()} aria-pressed={visible} onClick={() => setVisible(value => !value)}>{visible ? <EyeOff className="size-4"/> : <Eye className="size-4"/>}</Button></div>;
}
