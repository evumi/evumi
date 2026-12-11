import type { Database } from "bun:sqlite";
import { HttpError } from "@evumi/shared";
import type { ControlDatabase } from "./index";

/**
 * Per-team consent for the in-app AI assistant and the per-member daily request count. The
 * flag lives on the tenant table outside the Drizzle schema Better Auth writes through. Both
 * parts are idempotent: an installation that already has them keeps them.
 */
export function aiAssistantMigration(db: Database) {
  const hasColumn = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('teams')").all()
    .some(column => column.name === "ai_enabled");
  if (!hasColumn) db.exec("ALTER TABLE teams ADD COLUMN ai_enabled INTEGER NOT NULL DEFAULT 0 CHECK(ai_enabled IN (0,1))");
  db.exec("CREATE TABLE IF NOT EXISTS ai_usage (user_id TEXT NOT NULL, day TEXT NOT NULL, requests INTEGER NOT NULL, PRIMARY KEY(user_id, day))");
}

/** Whether the team allows its members to ask the assistant. No role check: callers authorize first. */
export function teamAiEnabled(db: ControlDatabase, teamId: string) {
  return !!db.sqlite.query<{ enabled: number }, [string]>("SELECT ai_enabled AS enabled FROM teams WHERE id=?").get(teamId)?.enabled;
}

/** The team's setting for a member to read; `canManage` is true for owners and administrators. */
export function teamAiSettings(db: ControlDatabase, userId: string, teamId: string) {
  const role = db.teamRole(userId, teamId);
  return { enabled: teamAiEnabled(db, teamId), canManage: role === "owner" || role === "admin" };
}

/** Turns the assistant on or off for the team. Owners and administrators only. */
export function setTeamAiEnabled(db: ControlDatabase, userId: string, teamId: string, enabled: unknown) {
  if (typeof enabled !== "boolean") throw new HttpError(400, "enabled must be true or false");
  db.requireTeamAdmin(userId, teamId);
  db.sqlite.query("UPDATE teams SET ai_enabled=? WHERE id=?").run(enabled ? 1 : 0, teamId);
  return teamAiSettings(db, userId, teamId);
}

const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

/**
 * Counts one assistant request for the member against today's cap (UTC day). Returns false,
 * without counting, when the cap is already used up; a cap of 0 means none. Old days are pruned.
 */
export function consumeAiRequest(db: ControlDatabase, userId: string, cap: number, now = Date.now()) {
  const day = utcDay(now);
  return db.sqlite.transaction(() => {
    const used = db.sqlite.query<{ requests: number }, [string, string]>("SELECT requests FROM ai_usage WHERE user_id=? AND day=?").get(userId, day)?.requests ?? 0;
    if (cap > 0 && used >= cap) return false;
    db.sqlite.query("INSERT INTO ai_usage(user_id,day,requests) VALUES (?,?,1) ON CONFLICT(user_id,day) DO UPDATE SET requests=requests+1").run(userId, day);
    db.sqlite.query("DELETE FROM ai_usage WHERE day<?").run(utcDay(now - 3 * 86400000));
    return true;
  }).immediate();
}

/**
 * Gives back one reserved daily request when an upstream or server fault prevented answering.
 * Clamped at 0 so repeated or stale refunds never turn the counter negative.
 */
export function refundAiRequest(db: ControlDatabase, userId: string, dayOrNow: number | string = Date.now()) {
  const day = typeof dayOrNow === "string" ? dayOrNow : utcDay(dayOrNow);
  db.sqlite.query("UPDATE ai_usage SET requests=MAX(0, requests-1) WHERE user_id=? AND day=?").run(userId, day);
}
