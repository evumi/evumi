import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as m from '@evumi/i18n/messages';
import { Input } from '@evumi/ui/components/input';
import { Label } from '@evumi/ui/components/label';
import { Checkbox } from '@evumi/ui/components/checkbox';
import { Skeleton } from '@evumi/ui/components/skeleton';
import { toast } from '@evumi/ui/components/sonner';
import { ErrorState } from '@evumi/ui';
import { api } from '../../lib/api';
import { SettingsSection, SaveButton, Feedback, message } from './settings-shared';

type Policy = {enabled:boolean;dailyLimit:number;resetTimezone:'UTC';teamEmailChannels:number;teamDailyNotificationEmails:number};
const queryKey = ['instance-admin','email-policy'];
export function AdminEmailSettings() {
  const query = useQuery({queryKey,queryFn:()=>api<Policy>('/api/admin/email'),retry:false});
  return <SettingsSection title={m.admin_email_title()} description={m.admin_email_description()}>
    {query.error?<ErrorState error={query.error} retry={()=>void query.refetch()}/>:query.isPending?<Skeleton className="h-56"/>:<EmailForm initial={query.data}/>}
  </SettingsSection>;
}
function EmailForm({initial}:{initial:Policy}) {
  const client = useQueryClient();
  const [enabled,setEnabled]=useState(initial.enabled),[limit,setLimit]=useState(String(initial.dailyLimit));
  const [channels,setChannels]=useState(String(initial.teamEmailChannels)),[daily,setDaily]=useState(String(initial.teamDailyNotificationEmails));
  const [pending,setPending]=useState(false),[error,setError]=useState(''),[success,setSuccess]=useState('');
  async function submit(event:FormEvent) {
    event.preventDefault();if(pending)return;
    setPending(true);setError('');setSuccess('');
    try {
      const saved=await api<Policy>('/api/admin/email',{enabled,dailyLimit:Number(limit),teamEmailChannels:Number(channels),teamDailyNotificationEmails:Number(daily)},'PUT');
      client.setQueryData(queryKey,saved);setEnabled(saved.enabled);setLimit(String(saved.dailyLimit));
      setChannels(String(saved.teamEmailChannels));setDaily(String(saved.teamDailyNotificationEmails));
      setSuccess(m.admin_email_saved());toast.success(m.admin_email_saved());
    } catch(e) {setError(message(e));toast.error(message(e));} finally {setPending(false);}
  }
  return <form onSubmit={submit} className="max-w-lg space-y-6">
    <div className="flex items-center justify-between gap-5"><div className="space-y-2"><Label htmlFor="daily-email-enabled">{m.admin_email_enabled()}</Label><p className="text-sm text-muted-foreground">{m.admin_email_enabled_hint()}</p></div><Checkbox id="daily-email-enabled" checked={enabled} onCheckedChange={value=>setEnabled(value===true)} disabled={pending}/></div>
    <div className="space-y-2"><Label htmlFor="daily-email-limit">{m.admin_email_limit()}</Label><Input id="daily-email-limit" type="number" inputMode="numeric" min={1} max={1000} step={1} required value={limit} onChange={e=>setLimit(e.target.value)} disabled={pending} className="max-w-40"/><p className="text-sm leading-6 text-muted-foreground">{m.admin_email_reset()}</p></div>
    <div className="space-y-6 border-t border-border pt-6">
      <h3 className="text-sm font-medium">{m.admin_email_notifications_title()}</h3>
      <div className="space-y-2"><Label htmlFor="team-email-channels">{m.admin_email_team_channels()}</Label><Input id="team-email-channels" type="number" inputMode="numeric" min={0} max={100} step={1} required value={channels} onChange={e=>setChannels(e.target.value)} disabled={pending} className="max-w-40"/><p className="text-sm leading-6 text-muted-foreground">{m.admin_email_team_channels_hint()}</p></div>
      <div className="space-y-2"><Label htmlFor="team-daily-notification-emails">{m.admin_email_team_daily()}</Label><Input id="team-daily-notification-emails" type="number" inputMode="numeric" min={0} max={10000} step={1} required value={daily} onChange={e=>setDaily(e.target.value)} disabled={pending} className="max-w-40"/><p className="text-sm leading-6 text-muted-foreground">{m.admin_email_team_daily_hint()}</p></div>
    </div>
    <Feedback error={error} success={success}/><SaveButton pending={pending}>{m.admin_email_save()}</SaveButton>
  </form>;
}
