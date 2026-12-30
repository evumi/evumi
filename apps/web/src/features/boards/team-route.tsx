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

export function resolveTeamRoute<T extends { id: string; slug: string; locked?: boolean }>(
  teams: readonly T[],
  teamSlug: string,
  lookup: { data?: { id: string; slug: string }; error: unknown; isPending: boolean },
) {
  const directTeam = teams.find((t) => t.slug === teamSlug);
  if (directTeam) {
    // Prefer directTeam (and its locked gate); ignore stale cached error or slug from a disabled query.
    return {
      directTeam,
      team: directTeam,
      resolvedSlug: directTeam.slug,
      error: null as unknown,
      isPending: false,
    };
  }
  const team = teams.find((t) => t.id === lookup.data?.id);
  return {
    directTeam: undefined,
    team,
    resolvedSlug: team ? lookup.data?.slug : undefined,
    error: lookup.error,
    isPending: lookup.isPending,
  };
}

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
    enabled: !directTeam,
    staleTime: 60_000,
    retry: false,
  });
  const { team, resolvedSlug: currentSlug, error, isPending } = resolveTeamRoute(me.teams, teamSlug, query);
  useEffect(() => {
    if (currentSlug && currentSlug !== teamSlug) onRenamed(currentSlug);
  }, [currentSlug, teamSlug]);
  if (isTwoFactorRequired(error)) return <AppFrame me={me} teamId={team?.id}><TeamTwoFactorNotice teamName={team?.name} /></AppFrame>;
  if (error) return <AppFrame me={me}><ErrorState error={error} retry={() => void query.refetch()} /></AppFrame>;
  if (isPending) return <AppFrame me={me}><Skeleton className="h-48" /></AppFrame>;
  if (!team) return <AppFrame me={me}><ErrorState error={new Error(m.could_not_load_your_account_0af80a())} retry={() => window.location.reload()} /></AppFrame>;
  // The team requires two-factor authentication and this account has not enabled it.
  if (team.locked) return <AppFrame me={me} teamId={team.id}><TeamTwoFactorNotice teamName={team.name} /></AppFrame>;
  return children(team);
}
