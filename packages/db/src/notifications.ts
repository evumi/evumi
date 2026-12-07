import type { Database } from "bun:sqlite";

/** Additive control-plane migration. Never opens an analytics database. */
export const notificationMigration = `
CREATE TABLE team_mcp_grants (
 id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE, client_id TEXT NOT NULL REFERENCES oauthClient(clientId) ON DELETE CASCADE,
 site_ids TEXT NOT NULL, channel_ids TEXT NOT NULL, scopes TEXT NOT NULL,
 authorized_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER, last_used_at INTEGER,
 UNIQUE(team_id,user_id,client_id)
);
CREATE TABLE notification_credentials (
 id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
 provider TEXT NOT NULL CHECK(provider IN ('telegram','feishu','bark','webhook')), ciphertext TEXT NOT NULL,
 version INTEGER NOT NULL DEFAULT 1, created_by TEXT NOT NULL REFERENCES user(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE notification_channels (
 id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
 name TEXT NOT NULL, provider TEXT NOT NULL, credential_id TEXT NOT NULL REFERENCES notification_credentials(id),
 parameters TEXT NOT NULL, site_ids TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','paused','archived')),
 version INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX notification_channels_team ON notification_channels(team_id,status);
CREATE TABLE notification_rules (
 id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
 name TEXT NOT NULL, config TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('draft','active','paused','archived')),
 version INTEGER NOT NULL DEFAULT 1, user_id TEXT NOT NULL REFERENCES user(id), grant_id TEXT REFERENCES team_mcp_grants(id) ON DELETE SET NULL,
 next_run_at INTEGER, occurrence_at INTEGER, evaluation_lease_until INTEGER, last_state TEXT, consecutive INTEGER NOT NULL DEFAULT 0, last_sent_at INTEGER, alerting INTEGER NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX notification_rules_due ON notification_rules(status,next_run_at);
CREATE TABLE notification_runs (
 id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
 rule_id TEXT REFERENCES notification_rules(id) ON DELETE SET NULL, rule_version INTEGER, occurrence TEXT NOT NULL,
 site_ids TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES user(id), grant_id TEXT REFERENCES team_mcp_grants(id) ON DELETE SET NULL,
 status TEXT NOT NULL, evidence TEXT, payload TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
 UNIQUE(team_id,occurrence)
);
CREATE INDEX notification_runs_created ON notification_runs(created_at);
CREATE INDEX notification_runs_rule ON notification_runs(rule_id);
CREATE TABLE notification_deliveries (
 id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
 run_id TEXT NOT NULL REFERENCES notification_runs(id) ON DELETE CASCADE,
 channel_id TEXT NOT NULL REFERENCES notification_channels(id), channel_version INTEGER NOT NULL, credential_version INTEGER NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('queued','sending','accepted','retrying','failed','skipped','ambiguous')),
 attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL, lease_until INTEGER, error_code TEXT, receipt TEXT,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(run_id,channel_id)
);
CREATE INDEX notification_deliveries_due ON notification_deliveries(status,next_attempt_at);
CREATE INDEX notification_deliveries_team ON notification_deliveries(team_id,created_at);
CREATE INDEX notification_deliveries_channel ON notification_deliveries(channel_id,created_at DESC);
CREATE TABLE notification_previews (
 id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
 rule_id TEXT NOT NULL REFERENCES notification_rules(id) ON DELETE CASCADE, rule_version INTEGER NOT NULL,
 channel_versions TEXT NOT NULL, user_id TEXT NOT NULL, grant_id TEXT, payload TEXT NOT NULL,
 created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE notification_idempotency (
 team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE, actor TEXT NOT NULL, action TEXT NOT NULL, key TEXT NOT NULL,
 fingerprint TEXT NOT NULL, result TEXT NOT NULL, created_at INTEGER NOT NULL,
 PRIMARY KEY(team_id,actor,action,key)
);
CREATE TABLE notification_audit (
 id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL, grant_id TEXT, action TEXT NOT NULL, resource_id TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX notification_audit_team ON notification_audit(team_id,created_at);
-- Deleting an OAuth client or user removes its grant; stop grant-owned work before grant_id is nulled.
CREATE TRIGGER notification_grant_deleted BEFORE DELETE ON team_mcp_grants BEGIN
 UPDATE notification_rules SET status='paused',last_state='authorization_revoked',next_run_at=NULL,version=version+1 WHERE grant_id=OLD.id AND status='active';
 UPDATE notification_deliveries SET status='skipped',error_code='authorization_revoked',updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE status IN ('queued','retrying') AND run_id IN (SELECT id FROM notification_runs WHERE grant_id=OLD.id);
END;
CREATE TABLE notification_rate_usage (bucket TEXT NOT NULL, window INTEGER NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(bucket,window));
`;

/** Upgrade both the original notification schema and installations with SET NULL FKs. */
export const notificationOwnershipMigration = `
CREATE TABLE notification_revoked_ownership (resource_id TEXT PRIMARY KEY);
CREATE INDEX IF NOT EXISTS notification_runs_created ON notification_runs(created_at);
CREATE INDEX IF NOT EXISTS notification_runs_rule ON notification_runs(rule_id);
-- Recover identifiable revocations from the previous trigger's SET NULL behavior.
INSERT OR IGNORE INTO notification_revoked_ownership
 SELECT id FROM notification_rules WHERE grant_id IS NULL AND last_state='authorization_revoked';
INSERT OR IGNORE INTO notification_revoked_ownership
 SELECT r.id FROM notification_runs r WHERE r.grant_id IS NULL AND EXISTS
 (SELECT 1 FROM notification_deliveries d WHERE d.run_id=r.id AND d.error_code='authorization_revoked');
DROP TRIGGER IF EXISTS notification_grant_deleted;
CREATE TRIGGER notification_grant_deleted BEFORE DELETE ON team_mcp_grants BEGIN
 INSERT OR IGNORE INTO notification_revoked_ownership SELECT id FROM notification_rules WHERE grant_id=OLD.id;
 INSERT OR IGNORE INTO notification_revoked_ownership SELECT id FROM notification_runs WHERE grant_id=OLD.id;
 UPDATE notification_rules SET status=CASE WHEN status='archived' THEN status ELSE 'paused' END,
 last_state='authorization_revoked',next_run_at=NULL,occurrence_at=NULL,evaluation_lease_until=NULL,
 consecutive=0,alerting=0,version=version+1,grant_id=NULL WHERE grant_id=OLD.id;
 UPDATE notification_deliveries SET status='skipped',error_code='authorization_revoked',updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER)
 WHERE status IN ('queued','retrying') AND run_id IN (SELECT id FROM notification_runs WHERE grant_id=OLD.id);
 UPDATE notification_runs SET grant_id=NULL WHERE grant_id=OLD.id;
END;
-- Explicit operations also support the original schema's NO ACTION foreign keys.
CREATE TRIGGER notification_rule_deleted BEFORE DELETE ON notification_rules BEGIN
 DELETE FROM notification_previews WHERE rule_id=OLD.id;
 UPDATE notification_runs SET rule_id=NULL WHERE rule_id=OLD.id;
 DELETE FROM notification_revoked_ownership WHERE resource_id=OLD.id;
END;
CREATE TRIGGER notification_run_deleted AFTER DELETE ON notification_runs BEGIN
 DELETE FROM notification_revoked_ownership WHERE resource_id=OLD.id;
END;
`;

/**
 * Accept email destinations and bound their cost per team. SQLite cannot alter a
 * CHECK, so rebuild credentials inside the migration transaction. Deferred FK
 * checks let channels keep referencing the rebuilt table by name.
 */
export const notificationEmailMigration = `
PRAGMA defer_foreign_keys = ON;
CREATE TABLE notification_credentials_copy AS SELECT * FROM notification_credentials;
DROP TABLE notification_credentials;
CREATE TABLE notification_credentials (
 id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
 provider TEXT NOT NULL CHECK(provider IN ('telegram','feishu','bark','webhook','email')), ciphertext TEXT NOT NULL,
 version INTEGER NOT NULL DEFAULT 1, created_by TEXT NOT NULL REFERENCES user(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
INSERT INTO notification_credentials(id,team_id,provider,ciphertext,version,created_by,created_at,updated_at)
 SELECT id,team_id,provider,ciphertext,version,created_by,created_at,updated_at FROM notification_credentials_copy;
DROP TABLE notification_credentials_copy;
ALTER TABLE email_delivery_settings ADD COLUMN team_email_channels INTEGER NOT NULL DEFAULT 3 CHECK(team_email_channels BETWEEN 0 AND 100);
ALTER TABLE email_delivery_settings ADD COLUMN team_daily_notification_emails INTEGER NOT NULL DEFAULT 20 CHECK(team_daily_notification_emails BETWEEN 0 AND 10000);
`;

/** Accept Honk destinations: rebuild the credentials CHECK as the email migration does. */
export const notificationHonkMigration = `
PRAGMA defer_foreign_keys = ON;
CREATE TABLE notification_credentials_copy AS SELECT * FROM notification_credentials;
DROP TABLE notification_credentials;
CREATE TABLE notification_credentials (
 id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
 provider TEXT NOT NULL CHECK(provider IN ('telegram','feishu','bark','webhook','email','honk')), ciphertext TEXT NOT NULL,
 version INTEGER NOT NULL DEFAULT 1, created_by TEXT NOT NULL REFERENCES user(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
INSERT INTO notification_credentials(id,team_id,provider,ciphertext,version,created_by,created_at,updated_at)
 SELECT id,team_id,provider,ciphertext,version,created_by,created_at,updated_at FROM notification_credentials_copy;
DROP TABLE notification_credentials_copy;
`;

/** SQL rebuilding notification_credentials CHECK constraint to also accept Slack and Discord. */
export const notificationSlackDiscordMigrationSql = `
PRAGMA defer_foreign_keys = ON;
CREATE TABLE notification_credentials_copy AS SELECT * FROM notification_credentials;
DROP TABLE notification_credentials;
CREATE TABLE notification_credentials (
 id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
 provider TEXT NOT NULL CHECK(provider IN ('telegram','feishu','bark','webhook','email','honk','slack','discord')), ciphertext TEXT NOT NULL,
 version INTEGER NOT NULL DEFAULT 1, created_by TEXT NOT NULL REFERENCES user(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
INSERT INTO notification_credentials(id,team_id,provider,ciphertext,version,created_by,created_at,updated_at)
 SELECT id,team_id,provider,ciphertext,version,created_by,created_at,updated_at FROM notification_credentials_copy;
DROP TABLE notification_credentials_copy;
`;

/**
 * Accept Slack and Discord destinations while preserving all existing credentials,
 * channels, and rules (monthly schedules are stored in notification_rules.config JSON).
 */
export function notificationSlackDiscordMigration(db: Database) {
  if (db.inTransaction) db.exec(notificationSlackDiscordMigrationSql);
  else db.transaction(() => db.exec(notificationSlackDiscordMigrationSql))();
}
