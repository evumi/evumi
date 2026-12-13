import * as m from "@evumi/i18n/messages";
import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LoaderCircle, LockKeyhole } from "lucide-react";
import { Button } from "@evumi/ui/components/button";
import { Checkbox } from "@evumi/ui/components/checkbox";
import { Label } from "@evumi/ui/components/label";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { toast } from "@evumi/ui/components/sonner";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@evumi/ui/components/dialog";
import { EmptyState, ErrorState } from "@evumi/ui";
import { api } from "../../lib/api";
import type { Me } from "../../lib/session";
import { Feedback, SettingsSection, message } from "./settings-shared";

/** GET/PUT /api/teams/:teamId/security. */
export type TeamSecurity = {
  requireTwoFactor: boolean;
  /** User ids, at most 500; the count is exact. */
  membersWithoutTwoFactor: string[];
  membersWithoutTwoFactorCount: number;
  memberCount: number;
  viewerTwoFactorEnabled: boolean;
  canManage: boolean;
};
export const teamSecurityKey = (teamId: string) => ["team-security", teamId] as const;
export function useTeamSecurity(teamId: string, enabled = true) {
  return useQuery({ queryKey: teamSecurityKey(teamId), queryFn: () => api<TeamSecurity>(`/api/teams/${teamId}/security`), enabled, retry: false });
}

/**
 * Shown in place of a team's pages when the team requires two-factor authentication and this
 * account has not enabled it. Without a team name, it stands for the team that owns a site.
 */
export function TeamTwoFactorNotice({ teamName }: { teamName?: string }) {
  return <EmptyState title={m.team_two_factor_locked_title()}
    action={<Button asChild iconLeft={<LockKeyhole />}><Link to="/settings/security" search={{}}>{m.team_two_factor_open_security()}</Link></Button>}>
    {teamName ? m.team_two_factor_locked_description({ team: teamName }) : m.team_two_factor_locked_generic()}
  </EmptyState>;
}

/** Team settings → General: an owner requires two-factor authentication of every member. */
export function TeamSecuritySection({ team }: { team: Me["teams"][number] }) {
  const client = useQueryClient(), query = useTeamSecurity(team.id);
  const [pending, setPending] = useState(false), [error, setError] = useState(""), [confirming, setConfirming] = useState(false);
  const security = query.data;
  async function save(requireTwoFactor: boolean) {
    if (pending) return;
    setPending(true); setError("");
    try {
      const saved = await api<TeamSecurity>(`/api/teams/${team.id}/security`, { requireTwoFactor }, "PUT");
      client.setQueryData(teamSecurityKey(team.id), saved);
      await Promise.all([
        client.invalidateQueries({ queryKey: ["workspace"] }),
        client.invalidateQueries({ queryKey: ["site-access"] }),
      ]);
      setConfirming(false);
      toast.success(requireTwoFactor ? m.team_two_factor_required_toast() : m.team_two_factor_lifted_toast());
    } catch (e) { setError(message(e)); toast.error(message(e)); }
    finally { setPending(false); }
  }
  function change(next: boolean) {
    if (!security || pending) return;
    setError("");
    // Turning it on shuts members out, so it is confirmed when anyone would be affected.
    if (next && security.membersWithoutTwoFactorCount > 0) setConfirming(true);
    else void save(next);
  }
  return <SettingsSection id="security" title={m.team_two_factor_title()} description={m.team_two_factor_description()}>
    {query.isPending ? <Skeleton className="h-24 w-full max-w-lg" /> : query.error ? <ErrorState error={query.error} retry={() => void query.refetch()} /> : security && <div className="max-w-lg space-y-4">
      <Label className="flex min-h-9 cursor-pointer items-start gap-3 text-sm font-medium leading-6">
        <Checkbox className="mt-1" checked={security.requireTwoFactor} disabled={pending || !security.canManage || (!security.requireTwoFactor && !security.viewerTwoFactorEnabled)}
          aria-describedby="team-two-factor-effect" onCheckedChange={value => change(value === true)} />
        <span>{m.team_two_factor_toggle()}</span>
      </Label>
      <p id="team-two-factor-effect" className="text-sm leading-6 text-muted-foreground">{m.team_two_factor_effect()}</p>
      <p className="text-sm leading-6 text-muted-foreground">
        {security.membersWithoutTwoFactorCount
          ? m.team_two_factor_members_without({ count: security.membersWithoutTwoFactorCount, total: security.memberCount })
          : m.team_two_factor_all_enrolled()}
      </p>
      {!security.canManage
        ? <p className="text-sm leading-6 text-muted-foreground">{m.team_two_factor_owner_only()}</p>
        : !security.viewerTwoFactorEnabled && !security.requireTwoFactor && <div className="space-y-3">
          <p className="text-sm leading-6 text-muted-foreground">{m.team_two_factor_enroll_first()}</p>
          <Button asChild variant="outline"><Link to="/settings/security" search={{ team: team.id }}>{m.team_two_factor_open_security()}</Link></Button>
        </div>}
      <Feedback error={error} />
      <Dialog open={confirming} onOpenChange={value => { if (!pending) setConfirming(value); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{m.team_two_factor_confirm_title()}</DialogTitle>
            <DialogDescription>{m.team_two_factor_confirm_description({ count: security.membersWithoutTwoFactorCount })}</DialogDescription>
          </DialogHeader>
          <Feedback error={error} />
          <DialogFooter>
            <DialogClose asChild><Button variant="outline" disabled={pending}>{m.cancel_2cd0f3()}</Button></DialogClose>
            <Button disabled={pending} aria-busy={pending} iconLeft={pending ? <LoaderCircle className="animate-spin" /> : undefined} onClick={() => void save(true)}>{m.team_two_factor_confirm_action()}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>}
  </SettingsSection>;
}
