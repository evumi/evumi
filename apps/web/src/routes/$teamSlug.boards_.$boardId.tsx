import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { AuthGate } from "../components/app-frame";
import { BoardPage } from "../features/boards/board-page";
import { validateBoardSearch } from "../features/boards/board-search";
import { TeamRoute } from "../features/boards/team-route";
import { noIndexHead } from "../lib/route-meta";

export const Route = createFileRoute("/$teamSlug/boards_/$boardId")({
  head: noIndexHead,
  validateSearch: validateBoardSearch,
  component: TeamBoard,
});

function TeamBoard() {
  const { teamSlug, boardId } = Route.useParams(), search = Route.useSearch(), navigate = useNavigate();
  return <AuthGate>{(me) => <TeamRoute me={me} teamSlug={teamSlug}
    onRenamed={(slug) => void navigate({ to: "/$teamSlug/boards/$boardId", params: { teamSlug: slug, boardId }, search, replace: true })}>
    {(team) => <BoardPage key={team.id} me={me} team={team} boardId={boardId} search={search} />}
  </TeamRoute>}</AuthGate>;
}
