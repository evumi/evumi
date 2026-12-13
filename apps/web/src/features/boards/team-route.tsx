import * as m from "@evumi/i18n/messages";
import { useQuery } from "@tanstack/react-query";
import { useEffect, type ReactNode } from "react";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { ErrorState } from "@evumi/ui";
import { AppFrame } from "../../components/app-frame";
import { api, isTwoFactorRequired } from "../../lib/api";
import type { Me } from "../../lib/session";
import { TeamTwoFactorNotice } from "../account/team-two-factor";
import type { Team } from "./api";

/**
 * Resolves the team a `/:teamSlug/...` address names, as the sites and rollup pages do, and
 * renders the page for it. `onRenamed` receives the team's current slug when the address used an
 * older one.
 */
export function TeamRoute({ me, teamSlug, onRenamed, children }: {
  me: Me; teamSlug: string; onRenamed: (slug: string) => void; children: (team: Team) => ReactNode;
}) {
  const directTeam = me.teams.find((t) => t.slug === teamSlug);
  const query = useQuery({
    queryKey: ["team-route", me.user.id, teamSlug],
    queryFn: () => api<{ id: string; slug: string }>(`/api/teams/by-slug/${encodeURIComponent(teamSlug)}`),
    staleTime: 60_000,
    retry: false,
  });
  const team = me.teams.find((t) => t.id === query.data?.id) ?? directTeam;
  const currentSlug = (team ? query.data?.slug : undefined) ?? directTeam?.slug;
  useEffect(() => {
    if (currentSlug && currentSlug !== teamSlug) onRenamed(currentSlug);
  }, [currentSlug, teamSlug]);
  if (isTwoFactorRequired(query.error)) return <AppFrame me={me} teamId={team?.id}><TeamTwoFactorNotice teamName={team?.name} /></AppFrame>;
  if (query.error) return <AppFrame me={me}><ErrorState error={query.error} retry={() => void query.refetch()} /></AppFrame>;
  if (!directTeam && query.isPending) return <AppFrame me={me}><Skeleton className="h-48" /></AppFrame>;
  if (!team) return <AppFrame me={me}><ErrorState error={new Error(m.could_not_load_your_account_0af80a())} retry={() => window.location.reload()} /></AppFrame>;
  // The team requires two-factor authentication and this account has not enabled it.
  if (team.locked) return <AppFrame me={me} teamId={team.id}><TeamTwoFactorNotice teamName={team.name} /></AppFrame>;
  return children(team);
}
