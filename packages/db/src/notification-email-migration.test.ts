import { test, expect } from "bun:test";
import { ControlDatabase } from "./index";
import { notificationEmailMigration, notificationHonkMigration } from "./notifications";

test("email migration keeps credentials referenced by existing channels", () => {
  const db = new ControlDatabase(":memory:");
  const sql = db.sqlite;
  sql.query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,1,NULL,0,0)").run("owner", "Owner", "owner@test.invalid");
  const team = db.createTeam("owner", "Team");
  // Recreate the pre-email schema so the rebuild runs against live references.
  sql.exec(`ALTER TABLE email_delivery_settings DROP COLUMN team_email_channels;
ALTER TABLE email_delivery_settings DROP COLUMN team_daily_notification_emails;
PRAGMA foreign_keys = OFF;
DROP TABLE notification_credentials;
CREATE TABLE notification_credentials (
 id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
 provider TEXT NOT NULL CHECK(provider IN ('telegram','feishu','bark','webhook')), ciphertext TEXT NOT NULL,
 version INTEGER NOT NULL DEFAULT 1, created_by TEXT NOT NULL REFERENCES user(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
PRAGMA foreign_keys = ON;`);
  sql.query("INSERT INTO notification_credentials VALUES ('cred',?,'bark','sealed',3,'owner',1,2)").run(team.id);
  sql.query("INSERT INTO notification_channels VALUES ('chan',?,'Phone','bark','cred','{}','[]','active',1,1,1)").run(team.id);
  expect(() => sql.query("INSERT INTO notification_credentials VALUES ('mail',?,'email','x',1,'owner',1,1)").run(team.id)).toThrow();

  sql.transaction(() => sql.exec(notificationEmailMigration))();

  expect(sql.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(sql.query("SELECT id,provider,ciphertext,version FROM notification_credentials").all())
    .toEqual([{ id: "cred", provider: "bark", ciphertext: "sealed", version: 3 }]);
  expect(sql.query("SELECT credential_id FROM notification_channels WHERE id='chan'").get()).toEqual({ credential_id: "cred" });
  sql.query("INSERT INTO notification_credentials VALUES ('mail',?,'email','x',1,'owner',1,1)").run(team.id);
  // The rebuilt parent still enforces the channel reference.
  expect(() => sql.query("DELETE FROM notification_credentials WHERE id='cred'").run()).toThrow();
  expect(sql.query("SELECT team_email_channels,team_daily_notification_emails FROM email_delivery_settings").get())
    .toEqual({ team_email_channels: 3, team_daily_notification_emails: 20 });
  expect(sql.query("SELECT name FROM sqlite_schema WHERE name='notification_credentials_copy'").get()).toBeNull();
});

test("Honk migration rebuilds the credentials CHECK and keeps referenced credentials", () => {
  const db = new ControlDatabase(":memory:");
  const sql = db.sqlite;
  sql.query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,1,NULL,0,0)").run("owner", "Owner", "owner@test.invalid");
  const team = db.createTeam("owner", "Team");
  // Recreate the pre-Honk schema so the rebuild runs against live references.
  sql.exec(`PRAGMA foreign_keys = OFF;
DROP TABLE notification_credentials;
CREATE TABLE notification_credentials (
 id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
 provider TEXT NOT NULL CHECK(provider IN ('telegram','feishu','bark','webhook','email')), ciphertext TEXT NOT NULL,
 version INTEGER NOT NULL DEFAULT 1, created_by TEXT NOT NULL REFERENCES user(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
PRAGMA foreign_keys = ON;`);
  sql.query("INSERT INTO notification_credentials VALUES ('cred',?,'email','sealed',2,'owner',1,2)").run(team.id);
  sql.query("INSERT INTO notification_channels VALUES ('chan',?,'Mail','email','cred','{}','[]','active',1,1,1)").run(team.id);
  const honk = () => sql.query("INSERT INTO notification_credentials VALUES ('honk',?,'honk','sealed',1,'owner',1,1)").run(team.id);
  expect(honk).toThrow();

  sql.transaction(() => sql.exec(notificationHonkMigration))();

  expect(sql.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(sql.query("SELECT id,provider,ciphertext,version FROM notification_credentials").all())
    .toEqual([{ id: "cred", provider: "email", ciphertext: "sealed", version: 2 }]);
  honk();
  expect(() => sql.query("INSERT INTO notification_credentials VALUES ('x',?,'pager','x',1,'owner',1,1)").run(team.id)).toThrow();
  // The rebuilt parent still enforces the channel reference.
  expect(() => sql.query("DELETE FROM notification_credentials WHERE id='cred'").run()).toThrow();
  expect(sql.query("SELECT name FROM sqlite_schema WHERE name='notification_credentials_copy'").get()).toBeNull();
});
