import type { Database } from "bun:sqlite";
import { customAlphabet } from "nanoid";
import { HttpError, teamSlugError } from "@evumi/shared";

const generate = customAlphabet("abcdefghijklmnopqrstuvwxyz0123456789", 6);
export function uniqueSlug(db: Database, kind: "team" | "site", next = generate): string {
  const query = kind === "team"
    ? db.query("SELECT 1 FROM teams WHERE slug=? UNION ALL SELECT 1 FROM team_slug_aliases WHERE slug=?")
    : db.query("SELECT 1 FROM sites WHERE public_slug=? UNION ALL SELECT 1 FROM site_share_aliases WHERE slug=?");
  for (let attempt = 0; attempt < 100; attempt++) {
    const slug = next();
    if (kind === "team" && teamSlugError(slug)) continue;
    if (!query.get(slug, slug)) return slug;
  }
  throw new Error("Could not allocate a unique slug");
}

export function validateTeamSlug(db: Database, value: string, teamId?: string): string {
  const error = teamSlugError(value);
  if (error) throw new HttpError(400, error);
  const existing = db.query<{ teamId: string }, [string]>(
    "SELECT team_id teamId FROM team_slug_aliases WHERE slug=?",
  ).get(value);
  if (existing && existing.teamId !== teamId)
    throw new HttpError(409, "This team URL is already in use");
  return value;
}

/** Runs within the same transaction as the schema version, including on upgrades. */
export function migrateSiteDirectory(db: Database) {
  db.exec(`
    ALTER TABLE sites ADD COLUMN is_listed INTEGER NOT NULL DEFAULT 0 CHECK(is_listed IN (0,1));
    CREATE TABLE team_slug_aliases (slug TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id));
    CREATE TABLE site_share_aliases (slug TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES sites(id));
    INSERT INTO team_slug_aliases SELECT slug,id FROM teams WHERE slug IS NOT NULL;
    INSERT INTO site_share_aliases SELECT public_slug,id FROM sites WHERE public_slug IS NOT NULL;
  `);
  for (const { id, slug } of db.query<{id:string;slug:string|null},[]>("SELECT id,slug FROM teams").all()) {
    const next = slug && !teamSlugError(slug) ? slug : uniqueSlug(db, "team");
    db.query("UPDATE teams SET slug=? WHERE id=?").run(next, id);
    db.query("INSERT OR IGNORE INTO team_slug_aliases VALUES (?,?)").run(next, id);
  }
  for (const { id } of db.query<{id:string},[]>("SELECT id FROM sites").all()) {
    const next = uniqueSlug(db, "site");
    db.query("UPDATE sites SET public_slug=? WHERE id=?").run(next, id);
    db.query("INSERT INTO site_share_aliases VALUES (?,?)").run(next, id);
  }
  // Reserve all historical team slugs. A different team must never take over an
  // old bookmark, including when two requests race past application validation.
  db.exec(`
    CREATE TRIGGER team_slug_insert_guard BEFORE INSERT ON teams BEGIN
      SELECT RAISE(ABORT,'Team URL is already in use') WHERE EXISTS
        (SELECT 1 FROM team_slug_aliases WHERE slug=NEW.slug AND team_id!=NEW.id);
    END;
    CREATE TRIGGER team_slug_update_guard BEFORE UPDATE OF slug ON teams BEGIN
      SELECT RAISE(ABORT,'Team URL is already in use') WHERE EXISTS
        (SELECT 1 FROM team_slug_aliases WHERE slug=NEW.slug AND team_id!=NEW.id);
    END;
    CREATE TRIGGER team_slug_insert_alias AFTER INSERT ON teams BEGIN
      INSERT OR IGNORE INTO team_slug_aliases VALUES (NEW.slug,NEW.id);
    END;
    CREATE TRIGGER team_slug_update_alias AFTER UPDATE OF slug ON teams BEGIN
      INSERT OR IGNORE INTO team_slug_aliases VALUES (NEW.slug,NEW.id);
    END;
  `);
}
