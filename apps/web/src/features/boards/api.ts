import { useQuery, type QueryClient } from "@tanstack/react-query";
import type { Board, BoardDefinition, BoardSummary, BoardVisibility, TeamRole } from "@evumi/shared";
import { api } from "../../lib/api";
import type { Me } from "../../lib/session";

export const boardsKey = (teamId: string) => ["boards", teamId] as const;
export const boardKey = (boardId: string) => ["board", boardId] as const;

export function useBoards(teamId: string) {
  return useQuery({ queryKey: boardsKey(teamId), queryFn: ({ signal }) => api<BoardSummary[]>(`/api/teams/${encodeURIComponent(teamId)}/boards`, undefined, undefined, signal), retry: false });
}
export function useBoard(boardId: string) {
  return useQuery({ queryKey: boardKey(boardId), queryFn: ({ signal }) => api<Board>(`/api/boards/${encodeURIComponent(boardId)}`, undefined, undefined, signal), retry: false });
}

export const createBoard = (teamId: string, input: { name: string; visibility: BoardVisibility; definition?: BoardDefinition }) =>
  api<Board>(`/api/teams/${encodeURIComponent(teamId)}/boards`, input, "POST");
export const updateBoard = (boardId: string, input: { version: number; name?: string; visibility?: BoardVisibility; definition?: BoardDefinition }) =>
  api<Board>(`/api/boards/${encodeURIComponent(boardId)}`, input, "PUT");
export const duplicateBoard = (boardId: string, input: { name: string; visibility: BoardVisibility }) =>
  api<Board>(`/api/boards/${encodeURIComponent(boardId)}/duplicate`, input, "POST");
export const deleteBoard = (boardId: string) =>
  api<{ deleted: true }>(`/api/boards/${encodeURIComponent(boardId)}`, undefined, "DELETE");

/** A saved board replaces its cached copy and refreshes the team's list. */
export function rememberBoard(client: QueryClient, board: Board) {
  client.setQueryData(boardKey(board.id), board);
  void client.invalidateQueries({ queryKey: boardsKey(board.teamId) });
}

/** Team owners, administrators and editors share boards with the team; the server decides. */
export const canShareBoards = (role: TeamRole) => role === "owner" || role === "admin" || role === "editor";
export type Team = Me["teams"][number];
