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
 * and pending challenges, and revoke every session so the account signs in afresh.
 * Returns counts only; the secret and backup codes are deleted unread.
 */
export function resetTwoFactor(db: Database, userId: string) {
  return db.transaction(() => {
    const wasEnabled = !!db.query<{ enabled: number }, [string]>("SELECT two_factor_enabled AS enabled FROM user WHERE id=?").get(userId)?.enabled;
    db.query("DELETE FROM two_factor WHERE user_id=?").run(userId);
    db.query("UPDATE user SET two_factor_enabled=0, updated_at=? WHERE id=?").run(Date.now(), userId);
    const trustedDevicesForgotten = forgetTrustedDevices(db, userId);
    const sessionsRevoked = db.query("DELETE FROM session WHERE user_id=?").run(userId).changes;
    return { wasEnabled, sessionsRevoked, trustedDevicesForgotten };
  })();
}
