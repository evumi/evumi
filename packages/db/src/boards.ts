import {
  HttpError, boardBreakdownLimits, boardLimits, boardWidgetSegments, isBoardSiteWidget, object, validBoardDefinition, validBoardInput, validBoardName, validBoardRange, validBoardVisibility,
  type Board, type BoardDefinition, type BoardSiteState, type BoardSiteWidget, type BoardSummary, type BoardVisibility, type BoardWidget, type TeamRole,
} from "@evumi/shared";
import type { ControlDatabase } from "./index";

/**
 * Boards belong to a team. A team board is shared with everyone who can see the team; a personal
 * board belongs to its owner and disappears with the owner's account or team membership, so it
 * never reappears after somebody rejoins. A board stores which reports to show, never data and
 * never a site's name: a deleted site leaves the board in place and its widgets without a source.
 * Idempotent, so upgrade tests that replay earlier migrations can run it again.
 */
export const boardsMigration = String.raw`
CREATE TABLE IF NOT EXISTS boards (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  visibility TEXT NOT NULL CHECK(visibility IN ('personal','team')),
  owner_id TEXT REFERENCES user(id) ON DELETE CASCADE,
  created_by TEXT REFERENCES user(id) ON DELETE SET NULL,
  updated_by TEXT REFERENCES user(id) ON DELETE SET NULL,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 100),
  definition TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK((visibility='personal') = (owner_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS boards_team ON boards(team_id, visibility);
CREATE INDEX IF NOT EXISTS boards_owner ON boards(owner_id) WHERE owner_id IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS membership_removed_boards AFTER DELETE ON memberships BEGIN
  DELETE FROM boards WHERE owner_id=OLD.user_id AND team_id=OLD.team_id;
END;`;

type Row = {
  id: string; teamId: string; name: string; visibility: BoardVisibility; ownerId: string | null;
  createdBy: string | null; createdByName: string | null; definition: string; widgetCount: number;
  version: number; createdAt: number; updatedAt: number;
};
const select = `SELECT b.id,b.team_id teamId,b.name,b.visibility,b.owner_id ownerId,b.created_by createdBy,u.name createdByName,
  b.definition,coalesce(json_array_length(b.definition,'$.widgets'),0) widgetCount,b.version,b.created_at createdAt,b.updated_at updatedAt
  FROM boards b LEFT JOIN user u ON u.id=b.created_by`;
const notFound = () => new HttpError(404, "Board not found");
const conflict = () => new HttpError(409, "This board changed. Reload before saving.");

/** Team owners, administrators and editors manage the team's shared boards. */
const canShare = (role: TeamRole) => role === "owner" || role === "admin" || role === "editor";

function summary(row: Row, userId: string, role: TeamRole): BoardSummary {
  return {
    id: row.id, teamId: row.teamId, name: row.name, visibility: row.visibility, createdBy: row.createdBy, createdByName: row.createdByName,
    createdAt: row.createdAt, updatedAt: row.updatedAt, version: row.version, widgetCount: row.widgetCount,
    canEdit: row.visibility === "personal" ? row.ownerId === userId : canShare(role),
  };
}

/**
 * The board and the reader's role in its team. Someone outside the team, and anyone but the
 * owner of a personal board, learns nothing: both are "not found". A member the team's
 * two-factor requirement refuses gets that refusal from teamRole().
 */
function readable(db: ControlDatabase, userId: string, boardId: string): { row: Row; role: TeamRole } {
  const row = db.sqlite.query<Row, [string]>(`${select} WHERE b.id=?`).get(boardId);
  if (!row) throw notFound();
  let role: TeamRole;
  try {
    role = db.teamRole(userId, row.teamId);
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) throw notFound();
    throw error;
  }
  if (row.visibility === "personal" && row.ownerId !== userId) throw notFound();
  return { row, role };
}

function requireCapacity(db: ControlDatabase, teamId: string, userId: string, visibility: BoardVisibility) {
  const { n } = (visibility === "team"
    ? db.sqlite.query<{ n: number }, [string]>("SELECT count(*) n FROM boards WHERE team_id=? AND visibility='team'").get(teamId)
    : db.sqlite.query<{ n: number }, [string, string]>("SELECT count(*) n FROM boards WHERE team_id=? AND owner_id=?").get(teamId, userId))!;
  const limit = visibility === "team" ? boardLimits.teamBoards : boardLimits.personalBoards;
  if (n >= limit) throw new HttpError(409, visibility === "team"
    ? `A team keeps at most ${limit} shared boards; delete one first`
    : `You can keep at most ${limit} personal boards in a team; delete one first`);
}

type SegmentRow = { type: "personal" | "site"; ownerId: string | null };
const segmentOf = (db: ControlDatabase, siteId: string, id: string) =>
  db.sqlite.query<SegmentRow, [string, string]>("SELECT type,owner_id ownerId FROM segments WHERE id=? AND site_id=?").get(id, siteId);

function widgetFunctionalConfig(widget: BoardSiteWidget): string {
  const { id: _id, title: _title, w: _w, h: _h, ...functional } = widget;
  return JSON.stringify(functional);
}

function redactNoAccessWidget(
  widget: BoardWidget,
  unavailable: Record<string, BoardSiteState>,
): BoardWidget {
  if (!isBoardSiteWidget(widget) || unavailable[widget.siteId] !== "no_access") return widget;
  const base = {
    id: widget.id,
    title: "",
    w: widget.w,
    h: widget.h,
    siteId: widget.siteId,
    filters: [] as BoardSiteWidget["filters"],
  };
  switch (widget.kind) {
    case "metric": return { ...base, kind: "metric", metric: widget.metric };
    case "timeseries": return { ...base, kind: "timeseries", metrics: widget.metrics };
    case "breakdown": return { ...base, kind: "breakdown", dimension: "page", limit: widget.limit };
    case "funnel": return { ...base, kind: "funnel", funnelId: "" };
    case "retention": return { ...base, kind: "retention" };
    case "realtime": return { ...base, kind: "realtime" };
  }
}

function matchesRedactedWidget(raw: Record<string, unknown>, stored: BoardSiteWidget): boolean {
  if (raw.kind !== stored.kind || raw.siteId !== stored.siteId) return false;
  if (raw.title !== undefined && raw.title !== "") return false;
  if (raw.filters !== undefined && (!Array.isArray(raw.filters) || raw.filters.length !== 0)) return false;
  switch (stored.kind) {
    case "metric":
      return raw.metric === stored.metric;
    case "timeseries":
      return Array.isArray(raw.metrics)
        && raw.metrics.length === stored.metrics.length
        && raw.metrics.every((metric, index) => metric === stored.metrics[index]);
    case "breakdown":
      return raw.dimension === "page" && (raw.limit ?? boardBreakdownLimits.default) === stored.limit;
    case "funnel":
      return raw.funnelId === "";
    case "retention":
    case "realtime":
      return true;
  }
}

/**
 * Reconciles a widget returned to the writer in redacted `no_access` form back to its stored
 * configuration and title while keeping the incoming layout (`w`, `h`) and order.
 */
function restoreInaccessibleWidget(
  raw: unknown,
  before: ReadonlyMap<string, BoardWidget>,
  open: ReadonlySet<string>,
): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.id !== "string") return raw;
  const stored = before.get(candidate.id);
  if (!stored || !isBoardSiteWidget(stored) || open.has(stored.siteId)) return raw;
  if (matchesRedactedWidget(candidate, stored)) {
    return { ...stored, w: candidate.w, h: candidate.h };
  }
  if (candidate.siteId === stored.siteId && candidate.kind === "funnel" && candidate.funnelId === "") {
    throw new HttpError(400, "A widget refers to a site you cannot open in this team");
  }
  return raw;
}

/**
 * What a saved board may refer to. A new or re-pointed widget needs a site of this team that the
 * writer can open, funnels belonging to that site, and segments the board's readers can use: a
 * shared board never carries a personal segment. A widget left functionally unchanged keeps a
 * site, funnel or segment that has since been removed or revoked so one stale widget does not
 * block every later save — without ever probing unauthorized sites.
 */
function requireReferences(
  db: ControlDatabase,
  userId: string,
  teamId: string,
  visibility: BoardVisibility,
  next: BoardDefinition,
  stored?: BoardDefinition,
  openSites?: ReadonlySet<string>,
) {
  const open = openSites ?? new Set(db.sites(userId, teamId).map((site) => site.id));
  const before = new Map(stored?.widgets.map((widget) => [widget.id, widget]));
  for (const widget of next.widgets) {
    if (!isBoardSiteWidget(widget)) continue;
    const old = before.get(widget.id);
    const kept = old && isBoardSiteWidget(old) && old.siteId === widget.siteId ? old : undefined;
    if (!open.has(widget.siteId)) {
      if (!kept || widgetFunctionalConfig(kept) !== widgetFunctionalConfig(widget))
        throw new HttpError(400, "A widget refers to a site you cannot open in this team");
      continue;
    }
    if (widget.kind === "funnel") {
      const keptFunnel = kept?.kind === "funnel" && kept.funnelId === widget.funnelId;
      const funnel = db.sqlite
        .query<{ archived: number }, [string, string]>(
          "SELECT archived FROM funnels WHERE id=? AND site_id=?",
        )
        .get(widget.funnelId, widget.siteId);
      if ((!funnel || funnel.archived) && !keptFunnel)
        throw new HttpError(400, "A widget refers to a funnel that does not exist on this site");
    }
    const keptSegments = new Set(kept ? boardWidgetSegments(kept) : []);
    for (const id of boardWidgetSegments(widget)) {
      const segment = segmentOf(db, widget.siteId, id);
      if (segment?.type === "personal" && visibility === "team")
        throw new HttpError(400, "A team board cannot use a personal segment; share the segment with the site first");
      if (!segment || (segment.type === "personal" && segment.ownerId !== userId)) {
        if (keptSegments.has(id)) continue;
        throw new HttpError(400, "A widget refers to a segment that no longer exists");
      }
    }
  }
}

/** Team boards first, then the reader's personal boards. Requires team membership. */
export function listBoards(db: ControlDatabase, userId: string, teamId: string): BoardSummary[] {
  const role = db.teamRole(userId, teamId);
  return db.sqlite.query<Row, [string, string]>(
    `${select} WHERE b.team_id=? AND (b.visibility='team' OR b.owner_id=?) ORDER BY b.visibility='team' DESC,lower(b.name),b.created_at`,
  ).all(teamId, userId).map((row) => summary(row, userId, role));
}

/**
 * A board with the sites its reader may open. Every other site a widget refers to is reported
 * only as removed or without access, by ID: its name and domain never leave the server.
 */
export function getBoard(db: ControlDatabase, userId: string, boardId: string): Board {
  const { row, role } = readable(db, userId, boardId);
  const stored = JSON.parse(row.definition) as BoardDefinition;
  const open = new Map(db.sites(userId, row.teamId).map((site) => [site.id, site]));
  const sites: Board["sites"] = [], unavailableSites: Record<string, BoardSiteState> = {};
  for (const id of new Set(stored.widgets.filter(isBoardSiteWidget).map((widget) => widget.siteId))) {
    const site = open.get(id);
    if (site) sites.push(site);
    else unavailableSites[id] = db.sqlite.query("SELECT 1 FROM sites WHERE id=? AND team_id=?").get(id, row.teamId) ? "no_access" : "removed";
  }
  const definition: BoardDefinition = {
    range: stored.range,
    widgets: stored.widgets.map((widget) => redactNoAccessWidget(widget, unavailableSites)),
  };
  return { ...summary(row, userId, role), definition, sites, unavailableSites };
}

export function createBoard(db: ControlDatabase, userId: string, teamId: string, raw: unknown, now = Date.now()): Board {
  const input = validBoardInput(raw), visibility = input.visibility!, definition = input.definition!;
  const id = crypto.randomUUID();
  return db.sqlite.transaction(() => {
    // Any member keeps personal boards; sharing one with the team needs editor access.
    if (!canShare(db.teamRole(userId, teamId)) && visibility === "team")
      throw new HttpError(403, "Team editor access required to share a board");
    requireCapacity(db, teamId, userId, visibility);
    requireReferences(db, userId, teamId, visibility, definition);
    db.sqlite.query("INSERT INTO boards(id,team_id,visibility,owner_id,created_by,updated_by,name,definition,version,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,1,?,?)")
      .run(id, teamId, visibility, visibility === "personal" ? userId : null, userId, userId, input.name!, JSON.stringify(definition), now, now);
    return getBoard(db, userId, id);
  }).immediate();
}

/**
 * Renames, re-arranges or re-shares a board. `version` is the one the writer loaded: a board
 * somebody else saved in between is refused with 409 instead of being overwritten. Taking a team
 * board private makes it the writer's personal board.
 */
export function updateBoard(db: ControlDatabase, userId: string, boardId: string, raw: unknown, now = Date.now()): Board {
  const fields = object(raw);
  const rawDefinition = fields.definition;
  const input = validBoardInput({ ...fields, definition: undefined }, true);
  if (rawDefinition !== undefined) {
    const def = object(rawDefinition);
    for (const key of Object.keys(def))
      if (key !== "range" && key !== "widgets") throw new HttpError(400, `Unknown board field: ${key.slice(0, 40)}`);
    if (!Array.isArray(def.widgets) || def.widgets.length > boardLimits.widgets)
      throw new HttpError(400, `A board holds at most ${boardLimits.widgets} widgets`);
    validBoardRange(def.range);
  }
  return db.sqlite.transaction(() => {
    const { row, role } = readable(db, userId, boardId);
    const visibility = input.visibility ?? row.visibility;
    if ((row.visibility === "team" || visibility === "team") && !canShare(role))
      throw new HttpError(403, "Team editor access required to change a shared board");
    if (input.version !== row.version) throw conflict();
    if (visibility !== row.visibility) requireCapacity(db, row.teamId, userId, visibility);
    const stored = JSON.parse(row.definition) as BoardDefinition;
    const open = new Set(db.sites(userId, row.teamId).map((site) => site.id));
    const before = new Map(stored.widgets.map((widget) => [widget.id, widget]));
    const definition = rawDefinition === undefined
      ? stored
      : validBoardDefinition(rawDefinition, (widget) => restoreInaccessibleWidget(widget, before, open));
    if (rawDefinition !== undefined || visibility !== row.visibility)
      requireReferences(db, userId, row.teamId, visibility, definition, stored, open);
    const changed = db.sqlite.query("UPDATE boards SET name=?,visibility=?,owner_id=?,definition=?,version=version+1,updated_by=?,updated_at=? WHERE id=? AND version=?")
      .run(input.name ?? row.name, visibility, visibility === "personal" ? userId : null, JSON.stringify(definition), userId, now, boardId, row.version).changes;
    if (!changed) throw conflict();
    return getBoard(db, userId, boardId);
  }).immediate();
}

/**
 * Copies a board the reader can see. The copy is personal unless asked otherwise, and carries
 * only what its new owner may use: widgets of sites they cannot open are left out, and so are
 * segment filters the copy's readers could not apply.
 */
export function duplicateBoard(db: ControlDatabase, userId: string, boardId: string, raw: unknown, now = Date.now()): Board {
  const input = object(raw ?? {});
  for (const key of Object.keys(input))
    if (key !== "name" && key !== "visibility") throw new HttpError(400, `Unknown board field: ${key.slice(0, 40)}`);
  const visibility = input.visibility === undefined ? "personal" : validBoardVisibility(input.visibility);
  const id = crypto.randomUUID();
  return db.sqlite.transaction(() => {
    const { row, role } = readable(db, userId, boardId);
    if (visibility === "team" && !canShare(role)) throw new HttpError(403, "Team editor access required to share a board");
    const name = input.name === undefined ? validBoardName(`${row.name.slice(0, boardLimits.nameLength - 7)} (copy)`) : validBoardName(input.name);
    requireCapacity(db, row.teamId, userId, visibility);
    const source = JSON.parse(row.definition) as BoardDefinition;
    const open = new Set(db.sites(userId, row.teamId).map((site) => site.id));
    const definition: BoardDefinition = {
      range: source.range,
      widgets: source.widgets.flatMap((widget): BoardWidget[] => {
        if (!isBoardSiteWidget(widget)) return [widget];
        if (!open.has(widget.siteId)) return [];
        const filters = widget.filters.filter((filter) => {
          if (filter.dimension !== "segment") return true;
          const segment = segmentOf(db, widget.siteId, filter.values[0]!);
          return !!segment && (segment.type === "site" || (visibility === "personal" && segment.ownerId === userId));
        });
        return [{ ...widget, filters }];
      }),
    };
    db.sqlite.query("INSERT INTO boards(id,team_id,visibility,owner_id,created_by,updated_by,name,definition,version,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,1,?,?)")
      .run(id, row.teamId, visibility, visibility === "personal" ? userId : null, userId, userId, name, JSON.stringify(definition), now, now);
    return getBoard(db, userId, id);
  }).immediate();
}

export function deleteBoard(db: ControlDatabase, userId: string, boardId: string) {
  db.sqlite.transaction(() => {
    const { row, role } = readable(db, userId, boardId);
    if (row.visibility === "team" && !canShare(role)) throw new HttpError(403, "Team editor access required to delete a shared board");
    db.sqlite.query("DELETE FROM boards WHERE id=?").run(boardId);
  }).immediate();
  return { deleted: true };
}
