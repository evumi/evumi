import { test, expect } from "bun:test";
import { ControlDatabase } from "./index";
import { notificationHonkMigration, notificationSlackDiscordMigration } from "./notifications";

test("Slack/Discord migration preserves existing channels, credentials, and rules, and allows slack, discord, and monthly rules", () => {
  const db = new ControlDatabase(":memory:");
  try {
    const sql = db.sqlite;
    sql
      .query(
        "INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,1,NULL,0,0)",
      )
      .run("owner", "Owner", "owner@test.invalid");
    const team = db.createTeam("owner", "Team");
    const site = db.createSite("owner", team.id, "example.test", "UTC");

    // Simulate a Honk-era database before notificationSlackDiscordMigration ran.
    sql.exec("BEGIN");
    sql.exec(notificationHonkMigration);
    sql.exec("COMMIT");

    // Seed pre-migration credentials, channels, and rules (Honk-era CHECK constraint).
    sql
      .query(
        "INSERT INTO notification_credentials VALUES ('cred-honk',?,'honk','sealed-honk',4,'owner',10,20)",
      )
      .run(team.id);
    sql
      .query(
        "INSERT INTO notification_channels VALUES ('chan-honk',?,'Ops Honk','honk','cred-honk','{}',?,'active',2,10,20)",
      )
      .run(team.id, JSON.stringify([site.id]));
    sql
      .query(
        "INSERT INTO notification_rules(id,team_id,name,config,status,version,user_id,grant_id,next_run_at,created_at,updated_at) VALUES ('rule-daily',?,?,'{\"kind\":\"daily\"}','active',1,'owner',NULL,NULL,10,20)",
      )
      .run(team.id, "Daily");

    const insertSlack = () =>
      sql
        .query(
          "INSERT INTO notification_credentials VALUES ('cred-slack',?,'slack','sealed-slack',1,'owner',30,30)",
        )
        .run(team.id);
    const insertDiscord = () =>
      sql
        .query(
          "INSERT INTO notification_credentials VALUES ('cred-discord',?,'discord','sealed-discord',1,'owner',30,30)",
        )
        .run(team.id);

    // Pre-migration database rejects slack & discord providers.
    expect(insertSlack).toThrow();
    expect(insertDiscord).toThrow();

    // Run migration standalone (handles transaction internally).
    notificationSlackDiscordMigration(sql);

    expect(sql.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(
      sql
        .query(
          "SELECT id,provider,ciphertext,version FROM notification_credentials WHERE id='cred-honk'",
        )
        .get(),
    ).toEqual({
      id: "cred-honk",
      provider: "honk",
      ciphertext: "sealed-honk",
      version: 4,
    });
    expect(
      sql
        .query(
          "SELECT id,name,credential_id,status,version FROM notification_channels WHERE id='chan-honk'",
        )
        .get(),
    ).toEqual({
      id: "chan-honk",
      name: "Ops Honk",
      credential_id: "cred-honk",
      status: "active",
      version: 2,
    });

    // Post-migration accepts slack and discord credentials + channels + monthly rules.
    insertSlack();
    insertDiscord();
    sql
      .query(
        "INSERT INTO notification_channels VALUES ('chan-slack',?,'Slack','slack','cred-slack','{}',?,'active',1,30,30)",
      )
      .run(team.id, JSON.stringify([site.id]));
    sql
      .query(
        "INSERT INTO notification_channels VALUES ('chan-discord',?,'Discord','discord','cred-discord','{}',?,'active',1,30,30)",
      )
      .run(team.id, JSON.stringify([site.id]));
    sql
      .query(
        "INSERT INTO notification_rules(id,team_id,name,config,status,version,user_id,grant_id,next_run_at,created_at,updated_at) VALUES ('rule-monthly',?,?,'{\"kind\":\"monthly\",\"dayOfMonth\":1}','active',1,'owner',NULL,NULL,30,30)",
      )
      .run(team.id, "Monthly");

    // Still rejects unknown providers and still enforces foreign key references.
    expect(() =>
      sql
        .query(
          "INSERT INTO notification_credentials VALUES ('cred-bad',?,'pager','x',1,'owner',30,30)",
        )
        .run(team.id),
    ).toThrow();
    expect(() =>
      sql.query("DELETE FROM notification_credentials WHERE id='cred-honk'").run(),
    ).toThrow();
    expect(
      sql
        .query(
          "SELECT name FROM sqlite_schema WHERE name='notification_credentials_copy'",
        )
        .get(),
    ).toBeNull();
  } finally {
    db.close();
  }
});
