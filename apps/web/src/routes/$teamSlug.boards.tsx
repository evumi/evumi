import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { AuthGate } from "../components/app-frame";
import { BoardsPage } from "../features/boards/boards-page";
import { TeamRoute } from "../features/boards/team-route";
import { noIndexHead } from "../lib/route-meta";

export const Route = createFileRoute("/$teamSlug/boards")({
  head: noIndexHead,
  component: TeamBoards,
});

function TeamBoards() {
  const { teamSlug } = Route.useParams(), navigate = useNavigate();
  return <AuthGate>{(me) => <TeamRoute me={me} teamSlug={teamSlug}
    onRenamed={(slug) => void navigate({ to: "/$teamSlug/boards", params: { teamSlug: slug }, search: {}, replace: true })}>
    {(team) => <BoardsPage key={team.id} me={me} team={team} />}
  </TeamRoute>}</AuthGate>;
}
