import { createFileRoute, Outlet, useRouterState, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { AuthGate, AppFrame } from "../components/app-frame";
import { SiteDirectory } from "../features/sites/site-directory";
import { directoryPreference, teamSitesLocation } from "../lib/team-sites";
import type { Me } from "../lib/session";
export const Route = createFileRoute("/sites")({
  validateSearch: (search: Record<string, unknown>): {team?: string} => ({team: typeof search.team === "string" ? search.team : undefined}),
  component: SitesRoute,
});
function SitesRoute() {
  const path = useRouterState({select:s => s.location.pathname});
  return path === "/sites" ? <AuthGate anonymous={<SiteDirectory me={null}/>}>{me => <SignedInDirectory me={me}/>}</AuthGate> : <Outlet/>;
}
function SignedInDirectory({me}:{me:Me}) {
  const search = Route.useSearch(), navigate = useNavigate();
  const explicitExplore = useRouterState({select:s => s.location.state.exploreSites === true});
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const preference = directoryPreference(me.user.id);
    // Without an explicit choice, prefer a team this account can open over one that still waits for two-factor authentication.
    const team = me.teams.find(t => t.id === search.team) || me.teams.find(t => t.id === preference.teamId) || me.teams.find(t => !t.locked) || me.teams[0];
    if (team && (search.team || (!explicitExplore && !preference.explore))) void navigate({...teamSitesLocation(team), replace:true});
    else setReady(true);
  }, [me.user.id, me.teams, search.team, explicitExplore, navigate]);
  return ready ? <SiteDirectory me={me}/> : <AppFrame me={me}><Skeleton className="h-48"/></AppFrame>;
}
