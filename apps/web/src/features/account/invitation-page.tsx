import { getLocale } from '@evumi/i18n';
import * as m from '@evumi/i18n/messages';
import { useState } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { authClient } from '@evumi/auth/client';
import { Button } from '@evumi/ui/components/button';
import { Skeleton } from '@evumi/ui/components/skeleton';
import { toast } from '@evumi/ui/components/sonner';
import type { TeamRole } from '@evumi/shared';
import { AppFrame } from '../../components/app-frame';
import { api } from '../../lib/api';
import type { Me } from '../../lib/session';
import { Feedback, SettingsSection, message, unwrap } from './settings-shared';
import { roleLabels } from './team-role';

export function InvitationPage({ me, id }: { me: Me; id: string }) {
  const client = useQueryClient(), organizations = authClient.useListOrganizations(), navigate = useNavigate();
  const [pending, setPending] = useState(false), [error, setError] = useState('');
  const query = useQuery({ queryKey: ['invitation', id, me.user.id], retry: false, queryFn: async () => {
    const result = await authClient.organization.getInvitation({ query: { id } });
    if (result.error?.code === 'YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION') throw new Error(m.invitation_wrong_account());
    if (result.error?.status === 400) throw new Error(m.invitation_unavailable());
    return unwrap(result);
  } });
  // Whether joining means enabling two-factor authentication. A failed lookup only hides the note.
  const requirement = useQuery({ queryKey: ['invitation-two-factor', id, me.user.id], retry: false, enabled: !!query.data,
    queryFn: () => api<{ requireTwoFactor: boolean; twoFactorEnabled: boolean }>(`/api/invitations/${encodeURIComponent(id)}/two-factor`) });
  async function accept() {
    if (pending || !query.data) return;
    setPending(true); setError('');
    try {
      unwrap(await authClient.organization.acceptInvitation({ invitationId: id }));
      toast.success(m.joined_team_ad5d41());
      await organizations.refetch();
      await client.invalidateQueries({ queryKey: ['workspace'] });
      await navigate({ to: '/sites', search: { team: query.data.organizationId } });
    } catch (e) { setError(message(e)); toast.error(message(e)); }
    finally { setPending(false); }
  }
  async function switchAccount() {
    if (pending) return;
    setPending(true); setError('');
    try { unwrap(await authClient.signOut()); client.clear(); }
    catch (e) { setError(message(e)); }
    finally { setPending(false); }
  }
  const invite = query.data;
  return <AppFrame me={me}><div className="mx-auto max-w-lg">
    <SettingsSection title={m.join_team_c2bfab()} description={m.invitation_confirmation_description()}>
      {query.isPending ? <Skeleton className="h-48" /> : query.error ? <Feedback error={message(query.error)} /> : invite && <div className="space-y-6">
        <h2 className="break-words text-xl font-semibold">{invite.organizationName}</h2>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-3 text-sm">
          <dt className="text-muted-foreground">{m.role_c47b54()}</dt><dd>{roleLabels[invite.role as TeamRole] || invite.role}</dd>
          <dt className="text-muted-foreground">{m.invited_email_label()}</dt><dd className="break-all">{invite.email}</dd>
          <dt className="text-muted-foreground">{m.invited_by_label()}</dt><dd className="break-all">{invite.inviterEmail}</dd>
          <dt className="text-muted-foreground">{m.invitation_expires_label()}</dt><dd>{new Date(invite.expiresAt).toLocaleString(getLocale())}</dd>
        </dl>
        {requirement.data?.requireTwoFactor && <p className="text-sm leading-6 text-muted-foreground">{requirement.data.twoFactorEnabled ? m.team_two_factor_invitation_ready() : m.team_two_factor_invitation_note()}</p>}
        <Button className="w-full" disabled={pending} aria-busy={pending} onClick={()=>void accept()}>{m.accept_invitation_a34e26()}</Button>
      </div>}
      <div className="mt-6 space-y-3 border-t border-border pt-5"><p className="break-all text-xs text-muted-foreground">{m.signed_in_as_value_5c8659({ p0: me.user.email })}</p><Feedback error={error} /><Button variant="outline" disabled={pending} onClick={()=>void switchAccount()}>{m.use_different_account()}</Button><Button asChild variant="ghost"><Link to="/sites">{m.back_to_sites_7f3b2c()}</Link></Button></div>
    </SettingsSection>
  </div></AppFrame>;
}
