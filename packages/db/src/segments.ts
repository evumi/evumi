import {
  HttpError, validFilters, validSegmentInput,
  type ReportFilter, type SavedSegment, type SegmentType,
} from "@evumi/shared";
import type { ControlDatabase } from "./index";

/**
 * Saved segments. Site segments belong to the site; personal segments belong to their owner and
 * disappear with the owner's account, team membership or (for guests) the site grant, so an old
 * personal segment never reappears after somebody rejoins. Idempotent, so upgrade tests that replay
 * earlier migrations can run it again.
 */
export const segmentsMigration = String.raw`
CREATE TABLE IF NOT EXISTS segments (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK(type IN ('personal','site')),
  owner_id TEXT REFERENCES user(id) ON DELETE CASCADE,
  created_by TEXT REFERENCES user(id) ON DELETE SET NULL,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 100),
  filters TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK((type='personal') = (owner_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS segments_site_name ON segments(site_id, lower(name)) WHERE type='site';
CREATE UNIQUE INDEX IF NOT EXISTS segments_personal_name ON segments(site_id, owner_id, lower(name)) WHERE type='personal';
CREATE INDEX IF NOT EXISTS segments_owner ON segments(owner_id) WHERE owner_id IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS membership_removed_segments AFTER DELETE ON memberships BEGIN
  DELETE FROM segments WHERE owner_id=OLD.user_id AND site_id IN (SELECT id FROM sites WHERE team_id=OLD.team_id);
END;
CREATE TRIGGER IF NOT EXISTS membership_guest_segments AFTER UPDATE OF role ON memberships WHEN NEW.role='guest' AND OLD.role!='guest' BEGIN
  DELETE FROM segments WHERE owner_id=NEW.user_id AND site_id IN (SELECT id FROM sites WHERE team_id=NEW.team_id)
    AND site_id NOT IN (SELECT site_id FROM site_grants WHERE user_id=NEW.user_id);
END;
CREATE TRIGGER IF NOT EXISTS site_grant_removed_segments AFTER DELETE ON site_grants BEGIN
  DELETE FROM segments WHERE owner_id=OLD.user_id AND site_id=OLD.site_id
    AND NOT EXISTS(SELECT 1 FROM memberships m JOIN sites s ON s.team_id=m.team_id WHERE s.id=OLD.site_id AND m.user_id=OLD.user_id AND m.role!='guest');
END;`;

/** Per site: site segments, and personal segments per member. */
export const segmentLimit = 100;

type Row = {
  id: string; siteId: string; name: string; type: SegmentType; ownerId: string | null;
  createdBy: string | null; createdByName: string | null; filters: string; createdAt: number; updatedAt: number;
};
const select = `SELECT g.id,g.site_id siteId,g.name,g.type,g.owner_id ownerId,g.created_by createdBy,u.name createdByName,g.filters,g.created_at createdAt,g.updated_at updatedAt
  FROM segments g LEFT JOIN user u ON u.id=g.created_by`;
const notFound = () => new HttpError(404, "Segment not found or no longer available; remove it from the filters");

/** Site editors manage site segments: team owner/admin/editor, or a guest with a site editor grant. */
function isSiteEditor(db: ControlDatabase, userId: string, siteId: string) {
  try {
    db.site(userId, siteId, true);
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.status === 403) return false;
    throw error;
  }
}

function view(row: Row, userId: string, editor: boolean): SavedSegment {
  return {
    id: row.id, siteId: row.siteId, name: row.name, type: row.type, filters: JSON.parse(row.filters),
    createdBy: row.createdBy, createdByName: row.createdByName, createdAt: row.createdAt, updatedAt: row.updatedAt,
    canEdit: row.type === "personal" ? row.ownerId === userId : editor,
  };
}

/** The row if `userId` may see it: any site segment, or the reader's own personal segment. */
function visibleRow(db: ControlDatabase, userId: string | null, siteId: string, id: string): Row | null {
  return db.sqlite.query<Row, [string, string, string]>(
    `${select} WHERE g.id=? AND g.site_id=? AND (g.type='site' OR g.owner_id=?)`,
  ).get(id, siteId, userId ?? "") ?? null;
}

/** Segments the member can see on a site, site segments first. Requires dashboard access. */
export function listSegments(db: ControlDatabase, userId: string, siteId: string): SavedSegment[] {
  db.site(userId, siteId);
  const editor = isSiteEditor(db, userId, siteId);
  return db.sqlite.query<Row, [string, string]>(
    `${select} WHERE g.site_id=? AND (g.type='site' OR g.owner_id=?) ORDER BY g.type='site' DESC,lower(g.name),g.created_at`,
  ).all(siteId, userId).map((row) => view(row, userId, editor));
}

function requireAvailableName(db: ControlDatabase, siteId: string, userId: string, type: SegmentType, name: string, id = "") {
  const clash = type === "site"
    ? db.sqlite.query("SELECT 1 FROM segments WHERE site_id=? AND type='site' AND lower(name)=lower(?) AND id!=?").get(siteId, name, id)
    : db.sqlite.query("SELECT 1 FROM segments WHERE site_id=? AND type='personal' AND owner_id=? AND lower(name)=lower(?) AND id!=?").get(siteId, userId, name, id);
  if (clash) throw new HttpError(409, type === "site" ? "A site segment with this name already exists" : "You already have a personal segment with this name");
}

function requireCapacity(db: ControlDatabase, siteId: string, userId: string, type: SegmentType) {
  const { n } = (type === "site"
    ? db.sqlite.query<{ n: number }, [string]>("SELECT count(*) n FROM segments WHERE site_id=? AND type='site'").get(siteId)
    : db.sqlite.query<{ n: number }, [string, string]>("SELECT count(*) n FROM segments WHERE site_id=? AND type='personal' AND owner_id=?").get(siteId, userId))!;
  if (n >= segmentLimit) throw new HttpError(409, `At most ${segmentLimit} ${type} segments are supported per site`);
}

export function createSegment(db: ControlDatabase, userId: string, siteId: string, raw: unknown, now = Date.now()): SavedSegment {
  const input = validSegmentInput(raw), type = input.type!;
  // Any dashboard member can save a personal segment; site segments need site editor access.
  db.site(userId, siteId, type === "site");
  const id = crypto.randomUUID();
  db.sqlite.transaction(() => {
    requireAvailableName(db, siteId, userId, type, input.name!);
    requireCapacity(db, siteId, userId, type);
    db.sqlite.query("INSERT INTO segments(id,site_id,type,owner_id,created_by,name,filters,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(id, siteId, type, type === "personal" ? userId : null, userId, input.name!, JSON.stringify(input.filters), now, now);
  })();
  // The creator of a site segment is a site editor; personal segments are editable by their owner.
  return view(visibleRow(db, userId, siteId, id)!, userId, true);
}

export function updateSegment(db: ControlDatabase, userId: string, siteId: string, id: string, raw: unknown, now = Date.now()): SavedSegment {
  const input = validSegmentInput(raw, true);
  db.site(userId, siteId);
  return db.sqlite.transaction(() => {
    const row = visibleRow(db, userId, siteId, id);
    if (!row) throw notFound();
    const type = input.type ?? row.type, name = input.name ?? row.name;
    // Changing or creating a shared segment, or taking one private, needs site editor access.
    if (row.type === "site" || type === "site") db.site(userId, siteId, true);
    if (type !== row.type) requireCapacity(db, siteId, userId, type);
    requireAvailableName(db, siteId, userId, type, name, id);
    db.sqlite.query("UPDATE segments SET name=?,type=?,owner_id=?,filters=?,updated_at=? WHERE id=?")
      .run(name, type, type === "personal" ? userId : null, input.filters ? JSON.stringify(input.filters) : row.filters, now, id);
    return view(visibleRow(db, userId, siteId, id)!, userId, type === "site" || isSiteEditor(db, userId, siteId));
  })();
}

export function deleteSegment(db: ControlDatabase, userId: string, siteId: string, id: string) {
  db.site(userId, siteId);
  db.sqlite.transaction(() => {
    const row = visibleRow(db, userId, siteId, id);
    if (!row) throw notFound();
    if (row.type === "site") db.site(userId, siteId, true);
    db.sqlite.query("DELETE FROM segments WHERE id=?").run(id);
  })();
  return { deleted: true };
}

/**
 * Stored filters of a segment the reader may use on this site. Call only after authorizing the
 * reader for the site; a null reader sees site segments only.
 */
export function segmentFilters(db: ControlDatabase, userId: string | null, siteId: string, id: string): ReportFilter[] {
  const row = visibleRow(db, userId, siteId, id);
  if (!row) throw notFound();
  return validFilters(JSON.parse(row.filters));
}
