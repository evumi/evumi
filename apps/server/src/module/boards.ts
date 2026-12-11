import { Elysia } from "elysia";
import { createBoard, deleteBoard, duplicateBoard, getBoard, listBoards, updateBoard } from "@evumi/db";
import { parseJsonBody } from "../middleware/json-body";
import { authPlugin } from "../plugins/auth";
import type { ServerServices } from "../services";

/**
 * Boards for team members. A board stores which reports to show; every widget still reads its
 * data from the site's own report endpoints, under that reader's site access. Nothing here
 * queries analytics, and public share pages, API keys and SDK hosts never see boards.
 */
export function boardsModule({ db, auth }: ServerServices) {
  return new Elysia({ name: "evumi-boards", aot: false })
    .use(authPlugin(auth))
    .onParse(parseJsonBody)
    .guard({ auth: true })
    .get("/teams/:teamId/boards", ({ user, params }) => listBoards(db, user.id, params.teamId))
    .post("/teams/:teamId/boards", ({ user, params, body }) => createBoard(db, user.id, params.teamId, body))
    .get("/boards/:boardId", ({ user, params }) => getBoard(db, user.id, params.boardId))
    .put("/boards/:boardId", ({ user, params, body }) => updateBoard(db, user.id, params.boardId, body))
    .post("/boards/:boardId/duplicate", ({ user, params, body }) => duplicateBoard(db, user.id, params.boardId, body))
    .delete("/boards/:boardId", ({ user, params }) => deleteBoard(db, user.id, params.boardId));
}
