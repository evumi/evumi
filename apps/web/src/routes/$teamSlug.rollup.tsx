import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { ErrorState } from "@evumi/ui";
import * as m from "@evumi/i18n/messages";
import { AuthGate, AppFrame } from "../components/app-frame";
import { TeamRollupPage } from "../features/sites/rollup-page";
import { TeamTwoFactorNotice } from "../features/account/team-two-factor";
import { api, isTwoFactorRequired } from "../lib/api";
import type { Me } from "../lib/session";
import { resolveTeamRoute } from "../features/boards/team-route";
import { noIndexHead } from "../lib/route-meta";

export const Route = createFileRoute("/$teamSlug/rollup")({
  head: noIndexHead,
  component: () => (
    <AuthGate>{(me) => <TeamRollupRoute me={me} />}</AuthGate>
  ),
});

function TeamRollupRoute({ me }: { me: Me }) {
  const { teamSlug } = Route.useParams();
  const navigate = useNavigate();
  const directTeam = me.teams.find((t) => t.slug === teamSlug);
  const query = useQuery({
    queryKey: ["team-route", me.user.id, teamSlug],
    queryFn: () =>
      api<{ id: string; slug: string }>(
        `/api/teams/by-slug/${encodeURIComponent(teamSlug)}`,
      ),
    enabled: !directTeam,
    staleTime: 60_000,
    retry: false,
  });
  const { team, resolvedSlug, error, isPending } = resolveTeamRoute(me.teams, teamSlug, query);
  useEffect(() => {
    if (!team || !resolvedSlug) return;
    if (resolvedSlug !== teamSlug) {
      void navigate({
        to: "/$teamSlug/rollup",
        params: { teamSlug: resolvedSlug },
        search: {},
        replace: true,
      });
    }
  }, [team?.id, resolvedSlug, teamSlug, navigate]);

  if (isTwoFactorRequired(error)) {
    return (
      <AppFrame me={me} teamId={team?.id}>
        <TeamTwoFactorNotice teamName={team?.name} />
      </AppFrame>
    );
  }
  if (error) {
    return (
      <AppFrame me={me}>
        <ErrorState error={error} retry={() => void query.refetch()} />
      </AppFrame>
    );
  }
  if (isPending) {
    return (
      <AppFrame me={me}>
        <Skeleton className="h-48" />
      </AppFrame>
    );
  }
  if (!team) {
    return (
      <AppFrame me={me}>
        <ErrorState
          error={new Error(m.could_not_load_your_account_0af80a())}
          retry={() => window.location.reload()}
        />
      </AppFrame>
    );
  }
  // The team requires two-factor authentication and this account has not enabled it.
  if (team.locked) {
    return (
      <AppFrame me={me} teamId={team.id}>
        <TeamTwoFactorNotice teamName={team.name} />
      </AppFrame>
    );
  }
  return <TeamRollupPage key={team.id} me={me} team={team} />;
}
