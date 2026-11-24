import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlDatabase, resetTwoFactor, twoFactorVersion } from "./index";

test("the two-factor migration is idempotent and leaves existing accounts and sessions intact", () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-2fa-migration-")), path = join(dir, "control.sqlite");
  try {
    let db = new ControlDatabase(path);
    db.sqlite.query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES ('owner','Owner','owner@example.test',1,NULL,0,0)").run();
    db.sqlite.query("INSERT INTO session(id,expires_at,token,created_at,updated_at,user_id) VALUES ('s','9999999999999','token',0,0,'owner')").run();
    // A partially applied upgrade (column present, ledger row missing) replays cleanly.
    db.sqlite.exec(`DROP TABLE two_factor; DELETE FROM schema_migrations WHERE version=${twoFactorVersion};`);
    db.close();
    for (let attempt = 0; attempt < 2; attempt++) {
      db = new ControlDatabase(path);
      expect(db.sqlite.query("SELECT id,two_factor_enabled FROM user").get()).toEqual({ id: "owner", two_factor_enabled: 0 });
      expect(db.sqlite.query("SELECT token FROM session").get()).toEqual({ token: "token" });
      expect(db.sqlite.query("SELECT name FROM pragma_table_info('two_factor') ORDER BY cid").all().map(c => (c as { name: string }).name))
        .toEqual(["id", "user_id", "secret", "backup_codes", "verified", "failed_verification_count", "locked_until"]);
      db.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("operator reset removes the factor, trusted devices and pending challenges and revokes sessions", () => {
  const db = new ControlDatabase(":memory:");
  try {
    for (const id of ["owner", "other"]) {
      db.sqlite.query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at,two_factor_enabled) VALUES (?,?,?,1,NULL,0,0,1)").run(id, id, id + "@example.test");
      db.sqlite.query("INSERT INTO two_factor(id,user_id,secret,backup_codes) VALUES (?,?,'sealed','sealed')").run("tf-" + id, id);
      db.sqlite.query("INSERT INTO session(id,expires_at,token,created_at,updated_at,user_id) VALUES (?,9999999999999,?,0,0,?)").run("s-" + id, "t-" + id, id);
      for (const identifier of ["trust-device-" + id, "2fa-" + id, "unrelated-" + id])
        db.sqlite.query("INSERT INTO verification(id,identifier,value,expires_at,created_at,updated_at) VALUES (?,?,?,9999999999999,0,0)").run(identifier, identifier, id);
    }
    expect(resetTwoFactor(db.sqlite, "owner")).toEqual({ wasEnabled: true, sessionsRevoked: 1, trustedDevicesForgotten: 1 });
    expect(db.sqlite.query("SELECT two_factor_enabled AS e FROM user WHERE id='owner'").get()).toEqual({ e: 0 });
    expect(db.sqlite.query("SELECT user_id FROM two_factor").all()).toEqual([{ user_id: "other" }]);
    expect(db.sqlite.query("SELECT user_id FROM session").all()).toEqual([{ user_id: "other" }]);
    expect(db.sqlite.query("SELECT identifier FROM verification WHERE value='owner'").all()).toEqual([{ identifier: "unrelated-owner" }]);
    expect(resetTwoFactor(db.sqlite, "owner")).toEqual({ wasEnabled: false, sessionsRevoked: 0, trustedDevicesForgotten: 0 });
  } finally { db.close(); }
});
