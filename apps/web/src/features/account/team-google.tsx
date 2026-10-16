import * as m from "@evumi/i18n/messages";
import {toast} from '@evumi/ui/components/sonner';
import { copyText } from "../../lib/feedback";
import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@evumi/ui/components/button';
import { Input } from '@evumi/ui/components/input';
import { Label } from '@evumi/ui/components/label';
import { Skeleton } from '@evumi/ui/components/skeleton';
import { ErrorState } from '@evumi/ui';
import { api } from '../../lib/api';
import { Feedback, SettingsSection, SaveButton, message } from './settings-shared';
type GoogleSettings={clientId:string;hasSecret:boolean;configured:boolean;canSave:boolean;source:string;updatedAt:number|null;callbackUrl:string};
export function TeamGoogle({teamId}:{teamId:string}) {
  const query=useQuery({queryKey:['team-google',teamId],queryFn:()=>api<GoogleSettings>(`/api/teams/${teamId}/integrations/google`)});
  return <SettingsSection id="integrations" title={m.google_integration_2cefdd()} description={m.all_sites_in_this_team_8319d1()}>{query.isPending?<Skeleton className="h-48"/>:query.error?<ErrorState error={query.error} retry={()=>void query.refetch()}/>:<GoogleForm teamId={teamId} config={query.data}/>}</SettingsSection>;
}
function GoogleForm({teamId,config}:{teamId:string;config:GoogleSettings}) {
  const [clientId,setClientId]=useState(config.clientId),[secret,setSecret]=useState(''),[pending,setPending]=useState(false),[error,setError]=useState(''),[success,setSuccess]=useState('');
  const client=useQueryClient();
  async function submit(e:FormEvent){e.preventDefault();if(pending)return;setPending(true);setError('');setSuccess('');try{const saved=await api<GoogleSettings>(`/api/teams/${teamId}/integrations/google`,{clientId:clientId.trim(),...(secret?{clientSecret:secret}:{})},'PUT');client.setQueryData(['team-google',teamId],saved);setSecret('');setClientId(saved.clientId);await client.invalidateQueries({predicate:query=>query.queryKey.some(k=>typeof k==='string'&&/google|ga4/.test(k))});setSuccess(m.team_google_settings_saved_open_523287());toast.success(m.team_google_settings_saved_open_523287());}catch(e){setError(message(e));toast.error(message(e));}finally{setPending(false);}}
  return <div className="space-y-6"><div className="space-y-2 text-sm leading-6 text-muted-foreground"><p>{m.create_a_web_application_oauth_b94e3e()}</p><Label htmlFor="google-callback" className="text-foreground">{m.authorized_redirect_uri_7fa2ba()}</Label><Input id="google-callback" readOnly value={config.callbackUrl} className="font-mono text-xs"/><Button variant="outline" onClick={async()=>{try{await copyText(config.callbackUrl);setSuccess(m.callback_url_copied_f36d6a());setError('');}catch{setError(m.could_not_copy_copy_the_66971a());}}}>{m.copy_callback_url_1d9d7d()}</Button></div>
    <form onSubmit={submit} className="max-w-xl space-y-5"><div className="space-y-2"><Label htmlFor="google-client-id">Client ID</Label><Input id="google-client-id" required autoComplete="off" maxLength={512} placeholder="…apps.googleusercontent.com" value={clientId} onChange={e=>setClientId(e.target.value)} disabled={pending||!config.canSave}/></div><div className="space-y-2"><Label htmlFor="google-client-secret">Client Secret</Label><Input id="google-client-secret" type="password" autoComplete="new-password" maxLength={4096} required={!config.hasSecret||clientId.trim()!==config.clientId} placeholder={config.hasSecret?m.configured_leave_blank_to_keep_74eaa2():m.enter_google_client_secret_244af2()} value={secret} onChange={e=>setSecret(e.target.value)} disabled={pending||!config.canSave}/><p className="text-xs leading-5 text-muted-foreground">{m.the_secret_is_encrypted_and_eedb18()}</p></div><p className="text-xs leading-5 text-muted-foreground">{config.source==='server'?m.currently_using_server_defaults_saving_991464():config.source==='team'?m.using_this_team_s_configuration_46170f():m.no_google_oauth_app_configured_40b163()}</p>{!config.canSave&&<p role="alert" className="text-sm text-destructive">{m.the_server_needs_token_encryption_095fe4()}</p>}<Feedback error={error} success={success}/><SaveButton pending={pending} disabled={!config.canSave}>{m.save_google_settings_bc3807()}</SaveButton></form>
  </div>;
}
