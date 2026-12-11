import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { ErrorState } from "@evumi/ui";
import * as m from "@evumi/i18n/messages";
import { AuthGate, AppFrame } from "../components/app-frame";
import { SiteDirectory } from "../features/sites/site-directory";
import { TeamTwoFactorNotice } from "../features/account/team-two-factor";
import { api } from "../lib/api";
import type { Me } from "../lib/session";
import { directoryPreference, rememberDirectory, teamSitesLocation } from "../lib/team-sites";
import { noIndexHead } from "../lib/route-meta";

export const Route = createFileRoute("/$teamSlug/sites")({
  head: noIndexHead,
  component: () => <AuthGate>{me => <TeamSites me={me}/>}</AuthGate>,
});
function TeamSites({me}:{me:Me}) {
  const {teamSlug} = Route.useParams(), navigate = useNavigate();
  const query = useQuery({
    queryKey: ["team-route", me.user.id, teamSlug],
    queryFn: () => api<{id:string;slug:string}>(`/api/teams/by-slug/${encodeURIComponent(teamSlug)}`),
    retry:false,
  });
  const team = me.teams.find(t => t.id === query.data?.id);
  useEffect(() => {
    if (!team || !query.data) return;
    rememberDirectory(me.user.id, team.id, !!directoryPreference(me.user.id).explore);
    if (query.data.slug !== teamSlug) void navigate({...teamSitesLocation(query.data), replace:true});
  }, [me.user.id, team?.id, query.data?.slug, teamSlug, navigate]);
  if (query.error) return <AppFrame me={me}><ErrorState error={query.error} retry={() => void query.refetch()}/></AppFrame>;
  if (query.isPending) return <AppFrame me={me}><Skeleton className="h-48"/></AppFrame>;
  if (!team) return <AppFrame me={me}><ErrorState error={new Error(m.could_not_load_your_account_0af80a())} retry={() => window.location.reload()}/></AppFrame>;
  // The team requires two-factor authentication and this account has not enabled it.
  if (team.locked) return <AppFrame me={me} teamId={team.id}><TeamTwoFactorNotice teamName={team.name}/></AppFrame>;
  return <SiteDirectory key={team.id} me={me} teamId={team.id}/>;
}
