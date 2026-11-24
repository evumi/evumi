import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlDatabase, resetTwoFactor, twoFactorHardeningVersion, twoFactorVersion } from "./index";

test("the two-factor migration is idempotent and leaves existing accounts and sessions intact", () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-2fa-migration-")), path = join(dir, "control.sqlite");
  try {
    let db = new ControlDatabase(path);
    db.sqlite.query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES ('owner','Owner','owner@example.test',1,NULL,0,0)").run();
    db.sqlite.query("INSERT INTO session(id,expires_at,token,created_at,updated_at,user_id) VALUES ('s','9999999999999','token',0,0,'owner')").run();
    // A partially applied upgrade (column present, ledger rows missing) replays cleanly.
    db.sqlite.exec(`DROP TABLE two_factor; DELETE FROM schema_migrations WHERE version IN (${twoFactorVersion},${twoFactorHardeningVersion});`);
    db.close();
    for (let attempt = 0; attempt < 2; attempt++) {
      db = new ControlDatabase(path);
      expect(db.sqlite.query("SELECT id,two_factor_enabled FROM user").get()).toEqual({ id: "owner", two_factor_enabled: 0 });
      expect(db.sqlite.query("SELECT token FROM session").get()).toEqual({ token: "token" });
      expect(db.sqlite.query("SELECT name FROM pragma_table_info('two_factor') ORDER BY cid").all().map(c => (c as { name: string }).name))
        .toEqual(["id", "user_id", "secret", "backup_codes", "verified", "failed_verification_count", "locked_until", "last_totp_step", "lockout_level", "lockout_escalated_until"]);
      db.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the hardening migration adds the TOTP step and lockout columns to existing enrollments", () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-2fa-hardening-")), path = join(dir, "control.sqlite");
  try {
    let db = new ControlDatabase(path);
    expect(twoFactorHardeningVersion).toBe(twoFactorVersion + 1);
    db.sqlite.query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at,two_factor_enabled) VALUES ('owner','Owner','owner@example.test',1,NULL,0,0,1)").run();
    // Roll back to the previous release: the table without the new columns, and no ledger entry.
    db.sqlite.exec(`ALTER TABLE two_factor DROP COLUMN last_totp_step; ALTER TABLE two_factor DROP COLUMN lockout_level; ALTER TABLE two_factor DROP COLUMN lockout_escalated_until;
      DELETE FROM schema_migrations WHERE version=${twoFactorHardeningVersion};`);
    db.sqlite.query("INSERT INTO two_factor(id,user_id,secret,backup_codes,failed_verification_count) VALUES ('tf','owner','sealed','sealed',3)").run();
    db.close();
    for (let attempt = 0; attempt < 2; attempt++) {
      db = new ControlDatabase(path);
      expect(db.sqlite.query("SELECT secret, failed_verification_count, last_totp_step, lockout_level, lockout_escalated_until FROM two_factor").get())
        .toEqual({ secret: "sealed", failed_verification_count: 3, last_totp_step: null, lockout_level: 0, lockout_escalated_until: null });
      // Partially applied (some columns present, ledger row missing) replays cleanly.
      db.sqlite.exec(`ALTER TABLE two_factor DROP COLUMN lockout_escalated_until; DELETE FROM schema_migrations WHERE version=${twoFactorHardeningVersion};`);
      db.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("operator reset removes the factor, trusted devices and pending challenges and revokes sessions", () => {
  const db = new ControlDatabase(":memory:");
  try {
    db.sqlite.query(`INSERT INTO "oauthClient"(id,"clientId","redirectUris") VALUES ('c','client','["http://127.0.0.1/callback"]')`).run();
    for (const id of ["owner", "other"]) {
      db.sqlite.query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at,two_factor_enabled) VALUES (?,?,?,1,NULL,0,0,1)").run(id, id, id + "@example.test");
      for (const [table, revoked] of [["oauthRefreshToken", null], ["oauthAccessToken", null], ["oauthAccessToken", 1]] as const)
        db.sqlite.query(`INSERT INTO "${table}"(id,"token","clientId","userId","expiresAt","createdAt","scopes","revoked") VALUES (?,?,'client',?,9999999999999,0,'analytics:read',?)`)
          .run(crypto.randomUUID(), crypto.randomUUID(), id, revoked);
      db.sqlite.query("INSERT INTO two_factor(id,user_id,secret,backup_codes) VALUES (?,?,'sealed','sealed')").run("tf-" + id, id);
      db.sqlite.query("INSERT INTO session(id,expires_at,token,created_at,updated_at,user_id) VALUES (?,9999999999999,?,0,0,?)").run("s-" + id, "t-" + id, id);
      for (const identifier of ["trust-device-" + id, "2fa-" + id, "unrelated-" + id])
        db.sqlite.query("INSERT INTO verification(id,identifier,value,expires_at,created_at,updated_at) VALUES (?,?,?,9999999999999,0,0)").run(identifier, identifier, id);
    }
    expect(resetTwoFactor(db.sqlite, "owner")).toEqual({ wasEnabled: true, sessionsRevoked: 1, trustedDevicesForgotten: 1, accessTokensRevoked: 1, refreshTokensRevoked: 1 });
    // Every OAuth token of the account is revoked (an already revoked one keeps its time); other accounts keep theirs.
    for (const table of ["oauthAccessToken", "oauthRefreshToken"])
      expect(db.sqlite.query(`SELECT "userId" AS user, count(*) AS n FROM "${table}" WHERE "revoked" IS NULL GROUP BY "userId"`).all()).toEqual([{ user: "other", n: 1 }]);
    expect(db.sqlite.query(`SELECT count(*) AS n FROM "oauthAccessToken" WHERE "userId"='owner' AND "revoked"=1`).get()).toEqual({ n: 1 });
    expect(db.sqlite.query("SELECT two_factor_enabled AS e FROM user WHERE id='owner'").get()).toEqual({ e: 0 });
    expect(db.sqlite.query("SELECT user_id FROM two_factor").all()).toEqual([{ user_id: "other" }]);
    expect(db.sqlite.query("SELECT user_id FROM session").all()).toEqual([{ user_id: "other" }]);
    expect(db.sqlite.query("SELECT identifier FROM verification WHERE value='owner'").all()).toEqual([{ identifier: "unrelated-owner" }]);
    expect(resetTwoFactor(db.sqlite, "owner")).toEqual({ wasEnabled: false, sessionsRevoked: 0, trustedDevicesForgotten: 0, accessTokensRevoked: 0, refreshTokensRevoked: 0 });
  } finally { db.close(); }
});
