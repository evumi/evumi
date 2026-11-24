import type { Database } from "bun:sqlite";

/**
 * Storage for Better Auth's twoFactor plugin. The TOTP secret and the backup codes are
 * sealed by Better Auth with the auth secret before they reach this table. Idempotent:
 * an installation that already has the column or table keeps them.
 */
export function twoFactorMigration(db: Database) {
  const hasColumn = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('user')").all()
    .some(column => column.name === "two_factor_enabled");
  if (!hasColumn) db.exec("ALTER TABLE user ADD COLUMN two_factor_enabled INTEGER NOT NULL DEFAULT 0 CHECK(two_factor_enabled IN (0,1))");
  db.exec(`CREATE TABLE IF NOT EXISTS two_factor (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES user(id) ON DELETE CASCADE,
  secret TEXT NOT NULL,
  backup_codes TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 1 CHECK(verified IN (0,1)),
  failed_verification_count INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER
);`);
}

/**
 * Two-factor hardening columns, appended as their own idempotent migration:
 * - last_totp_step: the latest 30-second TOTP step accepted for the account; a code is accepted
 *   only for a later step, so each step signs in once (RFC 6238 section 5.2).
 * - lockout_level: consecutive lockouts since the last verified code; it sets the next lock's
 *   length (15 minutes, 1 hour, then 24 hours) and survives an expired lock.
 * - lockout_escalated_until: the lock already escalated and reported, so concurrent failures
 *   escalate and email the owner once per lockout.
 */
export function twoFactorHardeningMigration(db: Database) {
  const columns = new Set(db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('two_factor')").all().map(column => column.name));
  if (!columns.has("last_totp_step")) db.exec("ALTER TABLE two_factor ADD COLUMN last_totp_step INTEGER");
  if (!columns.has("lockout_level")) db.exec("ALTER TABLE two_factor ADD COLUMN lockout_level INTEGER NOT NULL DEFAULT 0");
  if (!columns.has("lockout_escalated_until")) db.exec("ALTER TABLE two_factor ADD COLUMN lockout_escalated_until INTEGER");
}

/**
 * Forget every device trusted to skip the second factor, and drop pending sign-in challenges.
 * Both store the user id as their Better Auth verification value; challenge attempt counters
 * ("2fa-attempts-…") carry no user data and expire with their challenge. Returns the number of
 * trusted devices forgotten.
 */
export function forgetTrustedDevices(db: Database, userId: string) {
  db.query("DELETE FROM verification WHERE value=? AND identifier LIKE '2fa-%'").run(userId);
  return db.query("DELETE FROM verification WHERE value=? AND identifier LIKE 'trust-device-%'").run(userId).changes;
}

/**
 * Operator recovery for a lost authenticator: remove the second factor, trusted devices
 * and pending challenges, revoke every session so the account signs in afresh, and revoke
 * the OAuth access and refresh tokens issued to the account's MCP clients and SDK hosts.
 * Returns counts only; the secret and backup codes are deleted unread.
 */
export function resetTwoFactor(db: Database, userId: string) {
  return db.transaction(() => {
    const now = Date.now();
    const wasEnabled = !!db.query<{ enabled: number }, [string]>("SELECT two_factor_enabled AS enabled FROM user WHERE id=?").get(userId)?.enabled;
    db.query("DELETE FROM two_factor WHERE user_id=?").run(userId);
    db.query("UPDATE user SET two_factor_enabled=0, updated_at=? WHERE id=?").run(now, userId);
    const trustedDevicesForgotten = forgetTrustedDevices(db, userId);
    const sessionsRevoked = db.query("DELETE FROM session WHERE user_id=?").run(userId).changes;
    const accessTokensRevoked = db.query('UPDATE "oauthAccessToken" SET "revoked"=? WHERE "userId"=? AND "revoked" IS NULL').run(now, userId).changes;
    const refreshTokensRevoked = db.query('UPDATE "oauthRefreshToken" SET "revoked"=? WHERE "userId"=? AND "revoked" IS NULL').run(now, userId).changes;
    return { wasEnabled, sessionsRevoked, trustedDevicesForgotten, accessTokensRevoked, refreshTokensRevoked };
  })();
}
