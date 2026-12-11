import type { Database } from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import { HttpError } from "@evumi/shared";
import type { ControlDatabase } from "./index";

/** Error code of the refusal a member gets from a team that requires two-factor authentication. */
export const TWO_FACTOR_REQUIRED = "two_factor_required";
export const TWO_FACTOR_REQUIRED_MESSAGE =
  "This team requires two-factor authentication. Enable it under Settings → Security to continue.";
export function twoFactorRequiredError() {
  return new HttpError(403, TWO_FACTOR_REQUIRED_MESSAGE, TWO_FACTOR_REQUIRED);
}

/**
 * A team owner can require two-factor authentication of every member. The column lives on the
 * tenant table but outside the Drizzle schema Better Auth writes through, so an organization
 * update can never change it. Idempotent: an installation that already has the column keeps it.
 */
export function teamTwoFactorMigration(db: Database) {
  const hasColumn = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('teams')").all()
    .some(column => column.name === "require_two_factor");
  if (!hasColumn) db.exec("ALTER TABLE teams ADD COLUMN require_two_factor INTEGER NOT NULL DEFAULT 0 CHECK(require_two_factor IN (0,1))");
}

const machine = new AsyncLocalStorage<true>();
/**
 * Runs control-data work for a principal that does not sign in: an API key or a schedule. A
 * team's two-factor requirement governs how people sign in, so it is not applied inside; the
 * membership and role of the user the credential belongs to are still checked. The scope ends
 * with the callback (and the work it awaits) and never reaches another request.
 */
export function asMachine<T>(work: () => T): T {
  return machine.run(true, work);
}
/** Whether the current work runs for an API key or a schedule rather than a signed-in person. */
export function isMachine() {
  return machine.getStore() === true;
}

/**
 * Whether the team's two-factor requirement currently refuses this member. False for someone
 * who is not a member: membership is a separate check.
 */
export function teamLocksMember(db: ControlDatabase, userId: string, teamId: string) {
  return !!db.sqlite.query<{ locked: number }, [string, string]>(
    "SELECT (t.require_two_factor=1 AND u.two_factor_enabled=0) locked FROM memberships m JOIN teams t ON t.id=m.team_id JOIN user u ON u.id=m.user_id WHERE m.user_id=? AND m.team_id=?",
  ).get(userId, teamId)?.locked;
}

export type TeamSecurity = {
  requireTwoFactor: boolean;
  /** User ids of members who have not enabled two-factor authentication, at most 500. */
  membersWithoutTwoFactor: string[];
  /** How many members have not enabled it; exact even when the list above is cut short. */
  membersWithoutTwoFactorCount: number;
  memberCount: number;
  viewerTwoFactorEnabled: boolean;
  /** Only an owner may change the requirement. */
  canManage: boolean;
};
const UNENROLLED_LIMIT = 500;

function userTwoFactorEnabled(db: ControlDatabase, userId: string) {
  return !!db.sqlite.query<{ enabled: number }, [string]>("SELECT two_factor_enabled AS enabled FROM user WHERE id=?").get(userId)?.enabled;
}

/** The team's sign-in policy and who does not meet it yet. Owners and administrators only. */
export function teamSecurity(db: ControlDatabase, userId: string, teamId: string): TeamSecurity {
  db.requireTeamAdmin(userId, teamId);
  const role = db.membershipRole(userId, teamId);
  const team = db.sqlite.query<{ required: number }, [string]>("SELECT require_two_factor AS required FROM teams WHERE id=?").get(teamId)!;
  const counts = db.sqlite.query<{ members: number; unenrolled: number }, [string]>(
    "SELECT count(*) AS members, coalesce(sum(u.two_factor_enabled=0),0) AS unenrolled FROM memberships m JOIN user u ON u.id=m.user_id WHERE m.team_id=?",
  ).get(teamId)!;
  const unenrolled = db.sqlite.query<{ id: string }, [string, number]>(
    "SELECT u.id FROM memberships m JOIN user u ON u.id=m.user_id WHERE m.team_id=? AND u.two_factor_enabled=0 ORDER BY m.created_at, u.id LIMIT ?",
  ).all(teamId, UNENROLLED_LIMIT).map(row => row.id);
  return {
    requireTwoFactor: !!team.required,
    membersWithoutTwoFactor: unenrolled,
    membersWithoutTwoFactorCount: counts.unenrolled,
    memberCount: counts.members,
    viewerTwoFactorEnabled: userTwoFactorEnabled(db, userId),
    canManage: role === "owner",
  };
}

/**
 * Turns the requirement on or off. Owners only. An owner must have enabled two-factor
 * authentication on their own account before requiring it of the team, so the change cannot
 * lock out the person making it.
 */
export function setTeamTwoFactorRequirement(db: ControlDatabase, userId: string, teamId: string, required: unknown): TeamSecurity {
  if (typeof required !== "boolean") throw new HttpError(400, "requireTwoFactor must be true or false");
  db.sqlite.transaction(() => {
    if (db.teamRole(userId, teamId) !== "owner") throw new HttpError(403, "Only a team owner can change the two-factor requirement");
    if (required && !userTwoFactorEnabled(db, userId))
      throw new HttpError(409, "Enable two-factor authentication on your own account before requiring it for the team");
    db.sqlite.query("UPDATE teams SET require_two_factor=? WHERE id=?").run(required ? 1 : 0, teamId);
  })();
  return teamSecurity(db, userId, teamId);
}

/**
 * What the invitee sees before accepting: whether the team requires two-factor authentication
 * and whether their account already has it. Only the invitation's recipient may ask.
 */
export function invitationTwoFactor(db: ControlDatabase, userId: string, invitationId: string, now = Date.now()) {
  const row = db.sqlite.query<{ required: number; enabled: number }, [string, string, number]>(
    `SELECT t.require_two_factor AS required, u.two_factor_enabled AS enabled
     FROM organization_invitations i JOIN teams t ON t.id=i.team_id JOIN user u ON lower(u.email)=lower(i.email)
     WHERE i.id=? AND u.id=? AND i.status='pending' AND i.expires_at>?`,
  ).get(invitationId, userId, now);
  if (!row) throw new HttpError(404, "Invitation not found");
  return { requireTwoFactor: !!row.required, twoFactorEnabled: !!row.enabled };
}

/** Names of the teams that would refuse the user without two-factor authentication. */
export function teamsRequiringTwoFactor(db: ControlDatabase, userId: string) {
  return db.sqlite.query<{ id: string; name: string }, [string]>(
    "SELECT t.id,t.name FROM teams t JOIN memberships m ON m.team_id=t.id WHERE m.user_id=? AND t.require_two_factor=1 ORDER BY t.created_at",
  ).all(userId);
}
