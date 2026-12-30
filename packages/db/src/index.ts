import { defaultPublicSettings, validPublicSettings } from "@evumi/shared";
import { RuntimeCleanupError } from '@evumi/shared/runtime-cleanup';
import type { Database } from "bun:sqlite";
import { OwnedSQLite } from "./owned-sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import {
	HttpError,
	normalizeDomain,
	type Site,
	type TeamRole,
	type Funnel,
	validFunnel,
	string,
} from "@evumi/shared";
import * as schema from "./schema";
import { migrateSiteDirectory, uniqueSlug } from "./slugs";
import { notificationMigration, notificationOwnershipMigration, notificationEmailMigration, notificationHonkMigration, notificationSlackDiscordMigration } from "./notifications";
import { segmentsMigration } from "./segments";
import { annotationsMigration } from "./annotations";
import { twoFactorHardeningMigration, twoFactorMigration } from "./two-factor";
import { shareLinksLockedFiltersMigration, shareLinksMigration } from "./share-links";
import { asMachine, isMachine, teamTwoFactorMigration, twoFactorRequiredError } from "./team-security";
import { aiAssistantMigration } from "./ai";
import { boardsMigration } from "./boards";
import { paymentsMigration } from "./payments";
import { crawlIngestKeyMigration } from "./api-keys";
export { uniqueSlug, validateTeamSlug } from "./slugs";
export { schema };
export * from "./settings";
export * from "./api-keys";
export * from "./admin";
export * from "./email-limits";
export * from "./integration-grants";
export * from "./segments";
export * from "./annotations";
export * from "./two-factor";
export * from "./site-lifecycle";
export * from "./share-links";
export * from "./boards";
export * from "./payments";
export * from "./team-security";
export * from "./ai";

// One grant per host domain: a client that serves several domains of a team (Berth services) gets
// a grant for each, so consenting for one domain no longer replaces the sites of another. Rows and
// ids are kept, so tokens issued against them stay valid.
function perDomainIntegrationGrants(db: Database) {
  db.exec(`CREATE TABLE integration_grants_v2 (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL REFERENCES oauthClient(clientId) ON DELETE CASCADE,
  site_ids TEXT NOT NULL,
  scopes TEXT NOT NULL,
  approved_by TEXT REFERENCES user(id) ON DELETE SET NULL,
  approved_at INTEGER NOT NULL,
  revoked_at INTEGER,
  last_used_at INTEGER,
  site_hint TEXT,
  UNIQUE(team_id, client_id, site_hint)
)`);
  // The copy is prepared against every parent table; skipping it when empty keeps partial schemas upgradable.
  if (db.query("SELECT 1 FROM integration_grants LIMIT 1").get())
    db.exec(`INSERT INTO integration_grants_v2(id,team_id,client_id,site_ids,scopes,approved_by,approved_at,revoked_at,last_used_at,site_hint)
  SELECT id,team_id,client_id,site_ids,scopes,approved_by,approved_at,revoked_at,last_used_at,site_hint FROM integration_grants`);
  db.exec("DROP TABLE integration_grants; ALTER TABLE integration_grants_v2 RENAME TO integration_grants;");
}

// SDK consent remembered before the consent page started forgetting it let the next authorization
// skip that page and issue tokens without a grant. SDK clients are the ones with integration grants.
function forgetSdkConsent(db: Database) {
  // Partial schemas in upgrade tests may lack the OAuth tables; there is nothing to forget there.
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='oauthConsent'").get()) return;
  db.exec('DELETE FROM "oauthConsent" WHERE "clientId" IN (SELECT client_id FROM integration_grants)');
}

// Enforce at most one OIDC identity per user at the database layer so concurrent callbacks
// cannot race past application-level checks and attach a second OIDC subject.
function oidcSingleLinkMigration(db: Database) {
  // Partial schemas in upgrade tests may lack the account table; skip safely there.
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='account'").get()) return;
  // Clean up any historical duplicate OIDC rows (keeping the earliest link per user) so
  // upgrading existing databases never fails startup with SQLITE_CONSTRAINT_UNIQUE.
  db.exec(`
    DELETE FROM account
    WHERE provider_id = 'oidc'
      AND EXISTS (
        SELECT 1 FROM account a2
        WHERE a2.provider_id = 'oidc'
          AND a2.user_id = account.user_id
          AND (
            a2.created_at < account.created_at
            OR (a2.created_at = account.created_at AND a2.rowid < account.rowid)
          )
      );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_account_oidc_user ON account(user_id, provider_id) WHERE provider_id = 'oidc';
  `);
}

const migrations = [
	String.raw`
CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, email_verified INTEGER NOT NULL DEFAULT 0, image TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE session (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, token TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, ip_address TEXT, user_agent TEXT, user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE);
CREATE INDEX session_user ON session(user_id);
CREATE TABLE account (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, provider_id TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE, access_token TEXT, refresh_token TEXT, id_token TEXT, access_token_expires_at INTEGER, refresh_token_expires_at INTEGER, scope TEXT, password TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX account_user ON account(user_id);
CREATE TABLE verification (id TEXT PRIMARY KEY, identifier TEXT NOT NULL, value TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX verification_identifier ON verification(identifier);
CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE memberships (team_id TEXT NOT NULL REFERENCES teams(id), user_id TEXT NOT NULL REFERENCES user(id), role TEXT NOT NULL CHECK(role IN ('owner','admin','editor','viewer','guest')), PRIMARY KEY(team_id,user_id));
CREATE TABLE sites (id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id), domain TEXT NOT NULL UNIQUE, timezone TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE site_domains (domain TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE);
CREATE TABLE site_grants (site_id TEXT NOT NULL REFERENCES sites(id), user_id TEXT NOT NULL REFERENCES user(id), role TEXT NOT NULL CHECK(role IN ('editor','viewer')), PRIMARY KEY(site_id,user_id));
CREATE TABLE daily_salts (day TEXT PRIMARY KEY, salt TEXT NOT NULL);
CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
INSERT INTO counters VALUES ('ingress', 0);
CREATE TABLE goals (id TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES sites(id), name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('event','page')), value TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(site_id,kind,value));
CREATE TABLE funnels (id TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES sites(id), name TEXT NOT NULL, version INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE funnel_versions (funnel_id TEXT NOT NULL REFERENCES funnels(id), version INTEGER NOT NULL, definition TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(funnel_id,version));
CREATE TABLE api_keys (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES user(id), token_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE outbox (id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL, dispatched_at INTEGER);
`,
`CREATE TABLE site_preferences (site_id TEXT PRIMARY KEY REFERENCES sites(id), preferences TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS demo_datasets (site_id TEXT PRIMARY KEY REFERENCES sites(id), dataset TEXT NOT NULL, event_count INTEGER NOT NULL, created_at INTEGER NOT NULL);`,
`CREATE TABLE google_connections (site_id TEXT PRIMARY KEY REFERENCES sites(id) ON DELETE CASCADE, credentials TEXT NOT NULL, property TEXT, connected_at INTEGER NOT NULL);
CREATE TABLE google_oauth_states (state_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE, site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE, verifier TEXT NOT NULL, expires_at INTEGER NOT NULL);`,
`CREATE TABLE import_runs (id TEXT PRIMARY KEY,site_id TEXT NOT NULL REFERENCES sites(id),team_id TEXT NOT NULL REFERENCES teams(id),user_id TEXT NOT NULL REFERENCES user(id),timezone TEXT NOT NULL,filename TEXT NOT NULL,bytes INTEGER NOT NULL,state TEXT NOT NULL,manifest_sha256 TEXT,created_at INTEGER NOT NULL);
CREATE INDEX import_runs_site ON import_runs(site_id,created_at);`,
`ALTER TABLE google_oauth_states ADD COLUMN purpose TEXT NOT NULL DEFAULT 'search-console';
CREATE TABLE google_ga4_connections (site_id TEXT PRIMARY KEY REFERENCES sites(id) ON DELETE CASCADE,id TEXT NOT NULL,credentials TEXT NOT NULL,connected_at INTEGER NOT NULL);
ALTER TABLE import_runs ADD COLUMN source TEXT NOT NULL DEFAULT 'plausible-csv';
CREATE TABLE ga4_import_runs (id TEXT PRIMARY KEY REFERENCES import_runs(id),config TEXT NOT NULL,checkpoint TEXT NOT NULL,progress TEXT NOT NULL,error TEXT);`,
`CREATE TABLE ce_import_runs (id TEXT PRIMARY KEY,site_id TEXT NOT NULL REFERENCES sites(id),team_id TEXT NOT NULL REFERENCES teams(id),user_id TEXT NOT NULL REFERENCES user(id),source_site_id TEXT NOT NULL,timezone TEXT NOT NULL,start_at INTEGER NOT NULL,end_at INTEGER NOT NULL,snapshot_id TEXT NOT NULL,manifest TEXT NOT NULL,manifest_sha256 TEXT NOT NULL,spool_sha256 TEXT,bytes INTEGER NOT NULL,state TEXT NOT NULL,created_at INTEGER NOT NULL);
CREATE INDEX ce_import_runs_site ON ce_import_runs(site_id,created_at);
CREATE TABLE ce_import_files (run_id TEXT NOT NULL REFERENCES ce_import_runs(id),filename TEXT NOT NULL,bytes INTEGER NOT NULL,sha256 TEXT NOT NULL,received INTEGER NOT NULL DEFAULT 0,verified INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(run_id,filename));`,
`CREATE TABLE ce_config_applications (run_id TEXT PRIMARY KEY REFERENCES ce_import_runs(id),site_id TEXT NOT NULL REFERENCES sites(id),actor_id TEXT NOT NULL REFERENCES user(id),preview_token TEXT NOT NULL,selected_keys TEXT NOT NULL,changes TEXT NOT NULL,applied_at INTEGER NOT NULL,rolled_back_at INTEGER);`,
`CREATE TABLE goals_v2 (id TEXT PRIMARY KEY,site_id TEXT NOT NULL REFERENCES sites(id),name TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('event','page')),value TEXT NOT NULL,created_at INTEGER NOT NULL,rule TEXT NOT NULL DEFAULT '{}',UNIQUE(site_id,kind,value,rule));
INSERT INTO goals_v2(id,site_id,name,kind,value,created_at) SELECT id,site_id,name,kind,value,created_at FROM goals;
DROP TABLE goals;
ALTER TABLE goals_v2 RENAME TO goals;`,
`ALTER TABLE api_keys ADD COLUMN team_id TEXT REFERENCES teams(id);
ALTER TABLE api_keys ADD COLUMN site_ids TEXT;
ALTER TABLE api_keys ADD COLUMN prefix TEXT NOT NULL DEFAULT '';
ALTER TABLE api_keys ADD COLUMN revoked_at INTEGER;
ALTER TABLE api_keys ADD COLUMN last_used_at INTEGER;
ALTER TABLE api_keys ADD COLUMN expires_at INTEGER;
CREATE INDEX api_keys_team ON api_keys(team_id,created_at);
CREATE TABLE api_key_limits (key_id TEXT PRIMARY KEY REFERENCES api_keys(id) ON DELETE CASCADE,started_at INTEGER NOT NULL,requests INTEGER NOT NULL);`,
`ALTER TABLE api_keys ADD COLUMN kind TEXT NOT NULL DEFAULT 'stats' CHECK(kind IN ('stats','sites'));
CREATE INDEX sites_team_cursor ON sites(team_id,id);
CREATE TABLE site_custom_properties (site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,property TEXT NOT NULL,PRIMARY KEY(site_id,property));`,
`ALTER TABLE sites ADD COLUMN name TEXT NOT NULL DEFAULT '';
INSERT INTO site_preferences(site_id,preferences,updated_at) SELECT id,'{}',strftime('%s','now')*1000 FROM sites WHERE id NOT IN (SELECT site_id FROM site_preferences);
UPDATE site_preferences SET preferences=json_set(preferences,'$.clientRevenue',json('true'),'$.crossDomain',json('true'));`,
`CREATE TABLE "oauthClient" (id TEXT PRIMARY KEY, "clientId" TEXT NOT NULL UNIQUE, "clientSecret" TEXT, "clientDiscoveryId" TEXT, "disabled" INTEGER, "skipConsent" INTEGER, "enableEndSession" INTEGER, "subjectType" TEXT, "scopes" TEXT, "clientCredentialsScopes" TEXT, "userId" TEXT REFERENCES "user"("id") ON DELETE CASCADE, "createdAt" INTEGER, "updatedAt" INTEGER, "name" TEXT, "uri" TEXT, "icon" TEXT, "contacts" TEXT, "tos" TEXT, "policy" TEXT, "softwareId" TEXT, "softwareVersion" TEXT, "softwareStatement" TEXT, "redirectUris" TEXT NOT NULL, "postLogoutRedirectUris" TEXT, "backchannelLogoutUri" TEXT, "backchannelLogoutSessionRequired" INTEGER, "tokenEndpointAuthMethod" TEXT, "applicationType" TEXT, "jwks" TEXT, "jwksUri" TEXT, "grantTypes" TEXT, "responseTypes" TEXT, "requirePKCE" INTEGER, "dpopBoundAccessTokens" INTEGER, "referenceId" TEXT, "metadata" TEXT);
CREATE INDEX "oauthClient_userId" ON "oauthClient"("userId");
CREATE TABLE "oauthResource" (id TEXT PRIMARY KEY, "identifier" TEXT NOT NULL UNIQUE, "name" TEXT NOT NULL, "accessTokenTtl" INTEGER, "refreshTokenTtl" INTEGER, "signingAlgorithm" TEXT, "signingKeyId" TEXT, "allowedScopes" TEXT, "customClaims" TEXT, "dpopBoundAccessTokensRequired" INTEGER, "disabled" INTEGER, "createdAt" INTEGER, "updatedAt" INTEGER, "policyVersion" INTEGER, "metadata" TEXT);
CREATE TABLE "oauthClientResource" (id TEXT PRIMARY KEY, "clientId" TEXT NOT NULL REFERENCES "oauthClient"("clientId") ON DELETE CASCADE, "resourceId" TEXT NOT NULL REFERENCES "oauthResource"("identifier") ON DELETE CASCADE, "metadata" TEXT, "createdAt" INTEGER);
CREATE INDEX "oauthClientResource_clientId" ON "oauthClientResource"("clientId");
CREATE INDEX "oauthClientResource_resourceId" ON "oauthClientResource"("resourceId");
CREATE UNIQUE INDEX "oauthClientResource_composite_0" ON "oauthClientResource"("clientId","resourceId");
CREATE TABLE "oauthRefreshToken" (id TEXT PRIMARY KEY, "token" TEXT NOT NULL UNIQUE, "clientId" TEXT NOT NULL REFERENCES "oauthClient"("clientId") ON DELETE CASCADE, "sessionId" TEXT REFERENCES "session"("id") ON DELETE SET NULL, "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE, "referenceId" TEXT, "authorizationCodeId" TEXT, "resources" TEXT, "requestedUserInfoClaims" TEXT, "expiresAt" INTEGER NOT NULL, "createdAt" INTEGER NOT NULL, "revoked" INTEGER, "rotatedAt" INTEGER, "rotationReplayResponse" TEXT, "rotationReplayExpiresAt" INTEGER, "authTime" INTEGER, "confirmation" TEXT, "scopes" TEXT NOT NULL);
CREATE INDEX "oauthRefreshToken_clientId" ON "oauthRefreshToken"("clientId");
CREATE INDEX "oauthRefreshToken_sessionId" ON "oauthRefreshToken"("sessionId");
CREATE INDEX "oauthRefreshToken_userId" ON "oauthRefreshToken"("userId");
CREATE INDEX "oauthRefreshToken_authorizationCodeId" ON "oauthRefreshToken"("authorizationCodeId");
CREATE TABLE "oauthAccessToken" (id TEXT PRIMARY KEY, "token" TEXT NOT NULL UNIQUE, "clientId" TEXT NOT NULL REFERENCES "oauthClient"("clientId") ON DELETE CASCADE, "sessionId" TEXT REFERENCES "session"("id") ON DELETE SET NULL, "userId" TEXT REFERENCES "user"("id") ON DELETE CASCADE, "referenceId" TEXT, "authorizationCodeId" TEXT, "resources" TEXT, "requestedUserInfoClaims" TEXT, "refreshId" TEXT REFERENCES "oauthRefreshToken"("id") ON DELETE CASCADE, "expiresAt" INTEGER NOT NULL, "createdAt" INTEGER NOT NULL, "revoked" INTEGER, "confirmation" TEXT, "scopes" TEXT NOT NULL);
CREATE INDEX "oauthAccessToken_clientId" ON "oauthAccessToken"("clientId");
CREATE INDEX "oauthAccessToken_sessionId" ON "oauthAccessToken"("sessionId");
CREATE INDEX "oauthAccessToken_userId" ON "oauthAccessToken"("userId");
CREATE INDEX "oauthAccessToken_authorizationCodeId" ON "oauthAccessToken"("authorizationCodeId");
CREATE INDEX "oauthAccessToken_refreshId" ON "oauthAccessToken"("refreshId");
CREATE TABLE "oauthConsent" (id TEXT PRIMARY KEY, "clientId" TEXT NOT NULL REFERENCES "oauthClient"("clientId") ON DELETE CASCADE, "userId" TEXT REFERENCES "user"("id") ON DELETE CASCADE, "referenceId" TEXT, "resources" TEXT, "requestedUserInfoClaims" TEXT, "scopes" TEXT NOT NULL, "createdAt" INTEGER NOT NULL, "updatedAt" INTEGER NOT NULL);
CREATE INDEX "oauthConsent_clientId" ON "oauthConsent"("clientId");
CREATE INDEX "oauthConsent_userId" ON "oauthConsent"("userId");
CREATE TABLE "oauthClientAssertion" (id TEXT PRIMARY KEY, "expiresAt" INTEGER NOT NULL);
CREATE TABLE mcp_grants (user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,client_id TEXT NOT NULL REFERENCES oauthClient(clientId) ON DELETE CASCADE,site_ids TEXT NOT NULL,authorized_at INTEGER NOT NULL,revoked_at INTEGER,PRIMARY KEY(user_id,client_id));`,
`ALTER TABLE teams ADD COLUMN slug TEXT;
ALTER TABLE teams ADD COLUMN logo TEXT;
ALTER TABLE teams ADD COLUMN metadata TEXT;
UPDATE teams SET slug='team-' || lower(hex(CAST(id AS BLOB)));
CREATE UNIQUE INDEX teams_slug ON teams(slug);
ALTER TABLE session ADD COLUMN active_organization_id TEXT;
CREATE TABLE memberships_v2 (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (lower(hex(randomblob(16)))),
  team_id TEXT NOT NULL REFERENCES teams(id),
  user_id TEXT NOT NULL REFERENCES user(id),
  role TEXT NOT NULL CHECK(role IN ('owner','admin','editor','viewer','guest')),
  created_at INTEGER NOT NULL DEFAULT 0,
  UNIQUE(team_id,user_id)
);
INSERT INTO memberships_v2(team_id,user_id,role,created_at)
  SELECT m.team_id,m.user_id,m.role,t.created_at FROM memberships m JOIN teams t ON t.id=m.team_id;
DROP TABLE memberships;
ALTER TABLE memberships_v2 RENAME TO memberships;
CREATE INDEX memberships_user ON memberships(user_id);
CREATE TABLE organization_invitations (
  id TEXT PRIMARY KEY,team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  email TEXT NOT NULL,role TEXT NOT NULL,status TEXT NOT NULL,
  inviter_id TEXT NOT NULL REFERENCES user(id),expires_at INTEGER NOT NULL,created_at INTEGER NOT NULL
);
CREATE INDEX organization_invitations_team ON organization_invitations(team_id);
CREATE INDEX organization_invitations_email ON organization_invitations(email);
-- Leaving through Better Auth and removal through site settings share cleanup.
-- Old site grants must never reappear if somebody later rejoins an organization.
CREATE TRIGGER membership_removed_grants AFTER DELETE ON memberships BEGIN
  DELETE FROM site_grants WHERE user_id=OLD.user_id AND site_id IN (SELECT id FROM sites WHERE team_id=OLD.team_id);
END;`,
`ALTER TABLE sites ADD COLUMN is_public INTEGER NOT NULL DEFAULT 0 CHECK(is_public IN (0,1));`,
`CREATE TABLE team_google_oauth (team_id TEXT PRIMARY KEY REFERENCES teams(id), credentials TEXT NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL REFERENCES user(id));
ALTER TABLE google_oauth_states ADD COLUMN client_binding TEXT;`,
`CREATE TABLE instance_admins (user_id TEXT PRIMARY KEY REFERENCES user(id) ON DELETE CASCADE, granted_at INTEGER NOT NULL);`,
`CREATE TABLE email_delivery_settings (id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),daily_limit INTEGER NOT NULL DEFAULT 3 CHECK(daily_limit BETWEEN 1 AND 1000),updated_at INTEGER NOT NULL);
INSERT INTO email_delivery_settings(id,enabled,daily_limit,updated_at) VALUES (1,1,3,0);
CREATE TABLE email_daily_usage (recipient_hash TEXT NOT NULL,day TEXT NOT NULL,attempts INTEGER NOT NULL,PRIMARY KEY(recipient_hash,day));
CREATE INDEX email_daily_usage_day ON email_daily_usage(day);`,
`ALTER TABLE sites ADD COLUMN public_settings TEXT;
ALTER TABLE sites ADD COLUMN public_slug TEXT;
UPDATE sites SET public_slug='share-' || lower(hex(randomblob(16)));
CREATE UNIQUE INDEX sites_public_slug ON sites(public_slug);`,
  migrateSiteDirectory,
  notificationMigration,
  notificationOwnershipMigration,
  notificationEmailMigration,
  String.raw`
CREATE TABLE IF NOT EXISTS instance_identity (id INTEGER PRIMARY KEY CHECK(id=1), instance_id TEXT NOT NULL, public_jwk TEXT NOT NULL, private_key_sealed TEXT NOT NULL, created_at INTEGER NOT NULL);`,
  String.raw`
CREATE TABLE IF NOT EXISTS integration_grants (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL REFERENCES oauthClient(clientId) ON DELETE CASCADE,
  site_ids TEXT NOT NULL,
  scopes TEXT NOT NULL,
  approved_by TEXT REFERENCES user(id) ON DELETE SET NULL,
  approved_at INTEGER NOT NULL,
  revoked_at INTEGER,
  last_used_at INTEGER,
  UNIQUE(team_id, client_id)
);`,
`CREATE TABLE host_enrollments (
  client_id TEXT PRIMARY KEY REFERENCES oauthClient(clientId) ON DELETE CASCADE,
  host_kind TEXT NOT NULL,
  account_id TEXT NOT NULL,
  account_name TEXT NOT NULL,
  panel_url TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','deregistered')),
  last_error TEXT,
  enrolled_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);`,
`CREATE TABLE site_external_refs (
  client_id TEXT NOT NULL REFERENCES oauthClient(clientId) ON DELETE CASCADE,
  external_ref TEXT NOT NULL,
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(client_id, external_ref)
);`,
`ALTER TABLE host_enrollments ADD COLUMN token_hash TEXT;
CREATE UNIQUE INDEX host_enrollments_token_hash ON host_enrollments(token_hash) WHERE token_hash IS NOT NULL;`,
`ALTER TABLE integration_grants ADD COLUMN site_hint TEXT;`,
  perDomainIntegrationGrants,
  forgetSdkConsent,
  notificationHonkMigration,
  segmentsMigration,
  annotationsMigration,
  twoFactorMigration,
  twoFactorHardeningMigration,
  notificationSlackDiscordMigration,
  shareLinksMigration,
  shareLinksLockedFiltersMigration,
  teamTwoFactorMigration,
  boardsMigration,
  paymentsMigration,
  crawlIngestKeyMigration,
  aiAssistantMigration,
  oidcSingleLinkMigration,
  function performanceIndexesMigration(sqlite: ControlDatabase["sqlite"]) {
    const hasColumns = (table: string, cols: readonly string[]) => {
      const info = sqlite
        .query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)")
        .all(table);
      if (!info.length) return false;
      const names = new Set(info.map((c) => c.name));
      return cols.every((col) => names.has(col));
    };
    if (hasColumns("outbox", ["kind", "created_at", "dispatched_at"])) {
      sqlite.exec("CREATE INDEX IF NOT EXISTS outbox_pending ON outbox(kind, created_at) WHERE dispatched_at IS NULL");
    }
    if (hasColumns("ce_import_runs", ["id", "state"])) {
      sqlite.exec("CREATE INDEX IF NOT EXISTS ce_import_runs_revoking ON ce_import_runs(id) WHERE state='revoking'");
    }
    if (hasColumns("notification_runs", ["rule_id", "rule_version", "status", "created_at", "id"])) {
      sqlite.exec("CREATE INDEX IF NOT EXISTS notification_runs_rule_ver_status ON notification_runs(rule_id, rule_version, status, created_at DESC, id DESC)");
    }
    if (hasColumns("notification_previews", ["expires_at", "rule_id"])) {
      sqlite.exec("CREATE INDEX IF NOT EXISTS notification_previews_expires ON notification_previews(expires_at)");
      sqlite.exec("CREATE INDEX IF NOT EXISTS notification_previews_rule ON notification_previews(rule_id)");
    }
    if (hasColumns("notification_idempotency", ["created_at"])) {
      sqlite.exec("CREATE INDEX IF NOT EXISTS notification_idempotency_created ON notification_idempotency(created_at)");
    }
    if (hasColumns("notification_audit", ["created_at"])) {
      sqlite.exec("CREATE INDEX IF NOT EXISTS notification_audit_created ON notification_audit(created_at)");
    }
    if (hasColumns("site_domains", ["site_id"])) {
      sqlite.exec("CREATE INDEX IF NOT EXISTS site_domains_site ON site_domains(site_id)");
    }
    if (hasColumns("sites", ["is_public", "created_at"])) {
      sqlite.exec("CREATE INDEX IF NOT EXISTS sites_public_created ON sites(created_at) WHERE is_public = 1");
    }
    if (hasColumns("funnels", ["site_id", "archived", "created_at"])) {
      sqlite.exec("CREATE INDEX IF NOT EXISTS funnels_site_active ON funnels(site_id, archived, created_at)");
    }
    if (hasColumns("site_grants", ["user_id"])) {
      sqlite.exec("CREATE INDEX IF NOT EXISTS site_grants_user ON site_grants(user_id)");
    }
    if (hasColumns("site_share_aliases", ["site_id"])) {
      sqlite.exec("CREATE INDEX IF NOT EXISTS site_share_aliases_site ON site_share_aliases(site_id)");
    }
  },
];

/** Versions the integration grant upgrade tests replay. */
export const perDomainGrantsVersion = migrations.indexOf(perDomainIntegrationGrants) + 1;
export const forgetSdkConsentVersion = migrations.indexOf(forgetSdkConsent) + 1;
/** Version of the two-factor migration; its upgrade test replays it. */
export const twoFactorVersion = migrations.indexOf(twoFactorMigration) + 1;
/** Version of the single-use TOTP step and lockout escalation migration that follows it. */
export const twoFactorHardeningVersion = migrations.indexOf(twoFactorHardeningMigration) + 1;
/** Version of the team two-factor requirement migration; its upgrade test replays it. */
export const teamTwoFactorVersion = migrations.indexOf(teamTwoFactorMigration) + 1;
/** Version of the boards migration; its upgrade test replays it. */
export const boardsVersion = migrations.indexOf(boardsMigration) + 1;
/** Version of the payment-provider migration. */
export const paymentsVersion = migrations.indexOf(paymentsMigration) + 1;
/** Version of the OIDC single-link partial unique index migration. */
export const oidcSingleLinkVersion = migrations.indexOf(oidcSingleLinkMigration) + 1;

/** Version of the notification ownership migration; the email migration follows it. Upgrade tests replay these two. */
export const notificationOwnershipVersion = migrations.indexOf(notificationOwnershipMigration) + 1;

export class ControlDatabase {
	readonly sqlite: OwnedSQLite;
	readonly orm: ReturnType<typeof drizzle<typeof schema>>;
	private static readonly SEQUENCE_BLOCK = 1000;
	private _ingestRevision = 0;
	private sequenceNext = 1;
	private sequenceEnd = 0;
	private closed = false;
	private saltPairCache = new Map<number, [string, string]>();
	private saltByDay = new Map<string, string>();
	private saltPrunedBefore?: string;
	constructor(path: string) {
		if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
		this.sqlite = new OwnedSQLite(path, { create: true, strict: true });
		try {
		this.sqlite.exec(
			"PRAGMA journal_mode = WAL; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -32000; PRAGMA mmap_size = 134217728; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
		);
		this.sqlite.exec(
			"CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)",
		);
		this.sqlite.transaction(() => {
			for (const [i, sql] of migrations.entries()) {
				if (
					this.sqlite
						.query("SELECT 1 FROM schema_migrations WHERE version = ?")
						.get(i + 1)
				)
					continue;
				if (typeof sql === "function") sql(this.sqlite);
				else this.sqlite.exec(sql);
				this.sqlite
					.query("INSERT INTO schema_migrations VALUES (?, ?)")
					.run(i + 1, Date.now());
			}
		})();
		this.orm = drizzle(this.sqlite, { schema });
		} catch (error) {
			try { this.sqlite.close(); } catch { throw new RuntimeCleanupError(); }
			throw error;
		}
	}
	get ingestRevision(): number {
		return this._ingestRevision;
	}
	bumpIngestRevision() {
		this._ingestRevision++;
	}
	private releaseUnusedSequence() {
		if (this.sequenceNext <= this.sequenceEnd) {
			const lastUsed = this.sequenceNext - 1;
			const reservedEnd = this.sequenceEnd;
			this.sequenceNext = 1;
			this.sequenceEnd = 0;
			this.sqlite
				.query("UPDATE counters SET value=? WHERE name='ingress' AND value=?")
				.run(lastUsed, reservedEnd);
		}
	}
	close() {
		if (this.closed) return;
		this.closed = true;
		try {
			this.releaseUnusedSequence();
		} finally {
			this.sqlite.close();
		}
	}
	createTeam(userId: string, name: string) {
		const id = crypto.randomUUID();
		this.sqlite.transaction(() => {
			this.sqlite
				.query("INSERT INTO teams(id,name,created_at,slug) VALUES (?, ?, ?, ?)")
				.run(id, name, Date.now(), uniqueSlug(this.sqlite, "team"));
			this.sqlite
				.query("INSERT INTO memberships(team_id,user_id,role,created_at) VALUES (?, ?, ?, ?)")
				.run(id, userId, "owner", Date.now());
		})();
		return { id, name, role: "owner" as TeamRole };
	}
	/**
	 * Every team the user belongs to. `twoFactorRequired` is the team's policy; `locked` means the
	 * policy refuses this user until they enable two-factor authentication. A locked team is
	 * listed so the console can say why it is unavailable; its data stays behind teamRole().
	 */
	teams(userId: string) {
		return this.sqlite
			.query<{ id: string; name: string; slug: string; role: TeamRole; twoFactorRequired: number; locked: number }, [string]>(
				"SELECT t.id,t.name,t.slug,m.role,t.require_two_factor twoFactorRequired,(t.require_two_factor=1 AND u.two_factor_enabled=0) locked FROM teams t JOIN memberships m ON m.team_id=t.id JOIN user u ON u.id=m.user_id WHERE m.user_id=? ORDER BY t.created_at",
			)
			.all(userId)
			.map((team) => ({ ...team, twoFactorRequired: !!team.twoFactorRequired, locked: !!team.locked }));
	}
	/** The teams whose data the user may reach now: teams() without the locked ones. Use it to fan out into sites. */
	accessibleTeams(userId: string) {
		const teams = this.teams(userId);
		return isMachine() ? teams : teams.filter((team) => !team.locked);
	}
	/** Runs work for an API key or a schedule; see asMachine. */
	asMachine<T>(work: () => T): T {
		return asMachine(work);
	}
  /** Resolves a team URL for one of its members. Membership only: a locked member still learns which team the URL names. */
  teamBySlug(userId: string, slug: string) {
    const team = this.sqlite.query<{id:string;slug:string},[string]>(
      "SELECT t.id,t.slug FROM teams t JOIN team_slug_aliases a ON a.team_id=t.id WHERE a.slug=?",
    ).get(slug);
    if (!team) throw new HttpError(404, "Team not found");
    this.membershipRole(userId, team.id);
    return team;
  }
	/**
	 * The role a membership holds, whatever the team's sign-in policy. For the target of a
	 * member-management action and for checks that only establish membership; the acting,
	 * signed-in member goes through teamRole().
	 */
	membershipRole(userId: string, teamId: string): TeamRole {
		const row = this.sqlite
			.query<{ role: TeamRole }, [string, string]>(
				"SELECT role FROM memberships WHERE user_id=? AND team_id=?",
			)
			.get(userId, teamId);
		if (!row) throw new HttpError(404, "Team not found");
		return row.role;
	}
	/**
	 * The role of the acting member. A team that requires two-factor authentication refuses a
	 * member who has not enabled it (403, code two_factor_required) — every console, MCP and SDK
	 * consent path reaches team data through here. API keys and schedules do not sign in and run
	 * inside asMachine(), where only membership and role are checked.
	 */
	teamRole(userId: string, teamId: string): TeamRole {
		const row = this.sqlite
			.query<{ role: TeamRole; locked: number }, [string, string]>(
				"SELECT m.role,(t.require_two_factor=1 AND u.two_factor_enabled=0) locked FROM memberships m JOIN teams t ON t.id=m.team_id JOIN user u ON u.id=m.user_id WHERE m.user_id=? AND m.team_id=?",
			)
			.get(userId, teamId);
		if (!row) throw new HttpError(404, "Team not found");
		if (row.locked && !isMachine()) throw twoFactorRequiredError();
		return row.role;
	}
	requireTeamAdmin(userId: string, teamId: string) {
		if (!["owner", "admin"].includes(this.teamRole(userId, teamId)))
			throw new HttpError(403, "Team administrator access required");
	}
	updateRole(actor: string, teamId: string, userId: string, role: TeamRole) {
		if (!["owner", "admin", "editor", "viewer", "guest"].includes(role))
			throw new HttpError(400, "Invalid role");
		this.sqlite.transaction(() => {
			this.requireTeamAdmin(actor, teamId);
			// The member being changed may not have enrolled; only the actor is held to the policy.
			const before = this.membershipRole(userId, teamId),
				actorRole = this.teamRole(actor, teamId);
			if ((before === "owner" || role === "owner") && actorRole !== "owner")
				throw new HttpError(403, "Only an owner can change ownership");
			if (before === "owner" && role !== "owner") {
				const { n } = this.sqlite
					.query<{ n: number }, [string]>(
						"SELECT count(*) n FROM memberships WHERE team_id=? AND role='owner'",
					)
					.get(teamId)!;
				if (n <= 1)
					throw new HttpError(409, "A team must retain at least one owner");
			}
			this.sqlite
				.query("UPDATE memberships SET role=? WHERE team_id=? AND user_id=?")
				.run(role, teamId, userId);
		})();
	}
	createSite(
		userId: string,
		teamId: string,
		domain: string,
		timezone: string,
	): Site {
		this.requireTeamAdmin(userId, teamId);
		domain = normalizeDomain(domain);
		if (
			!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?::\d+)?$/.test(
				domain,
			) ||
			domain.length > 253
		)
			throw new HttpError(400, "Invalid tracking domain");
		const site = {
			id: crypto.randomUUID(),
			teamId,
			domain,
			timezone,
			createdAt: Date.now(),
		};
		if (this.resolveDomain(domain))
			throw new HttpError(409, "Tracking domain is already registered");
		this.sqlite.transaction(() => {
			this.sqlite
				.query("INSERT INTO sites(id,team_id,domain,timezone,created_at,public_slug) VALUES (?, ?, ?, ?, ?, ?)")
				.run(site.id, teamId, domain, timezone, site.createdAt, uniqueSlug(this.sqlite, "site"));
			this.sqlite
				.query("INSERT INTO site_domains VALUES (?, ?)")
				.run(domain, site.id);
		})();
		this.bumpIngestRevision();
		return site;
	}
	resolveDomain(domain: string): Site | null {
		return this.sqlite
			.query<Site, [string]>(
				"SELECT s.id, s.name, s.team_id teamId, s.domain, s.timezone, s.created_at createdAt FROM sites s JOIN site_domains d ON d.site_id=s.id WHERE d.domain=?",
			)
			.get(domain);
	}
	site(userId: string, siteId: string, write = false): Site {
		const site = this.sqlite
			.query<Site, [string]>(
				"SELECT id, name, team_id teamId, domain, timezone, created_at createdAt FROM sites WHERE id=?",
			)
			.get(siteId);
		if (!site) throw new HttpError(404, "Site not found");
		let role = this.teamRole(userId, site.teamId);
		if (role === "guest") {
			const grant = this.sqlite
				.query<{ role: "editor" | "viewer" }, [string, string]>(
					"SELECT role FROM site_grants WHERE site_id=? AND user_id=?",
				)
				.get(siteId, userId);
			if (!grant) throw new HttpError(404, "Site not found");
			role = grant.role;
		}
		if (write && role === "viewer")
			throw new HttpError(403, "Site editor access required");
		return site;
	}
	sites(userId: string, teamId: string): Site[] {
		this.teamRole(userId, teamId);
		return this.sqlite
			.query<Site & { effectiveRole: string }, [string, string]>(
				`SELECT s.id,s.name,s.team_id teamId,s.domain,s.timezone,s.created_at createdAt,s.is_public isPublic,EXISTS(SELECT 1 FROM demo_datasets dd WHERE dd.site_id=s.id) isDemo,CASE WHEN m.role='guest' THEN g.role ELSE m.role END effectiveRole FROM sites s JOIN memberships m ON m.team_id=s.team_id LEFT JOIN site_grants g ON g.site_id=s.id AND g.user_id=m.user_id WHERE m.user_id=? AND s.team_id=? AND (m.role != 'guest' OR g.role IS NOT NULL) ORDER BY s.created_at`,
			)
			.all(userId, teamId)
			.map(({ effectiveRole, ...s }) => ({
				...s,
				canEdit: effectiveRole !== "viewer",
                canManage: ["owner", "admin"].includes(effectiveRole),
                isPublic: !!s.isPublic,
			}));
	}

    /** Public access is opt-in at report endpoints; management always uses site(). */
    reportSite(userId: string | null, siteId: string): Site {
        const row = this.sqlite.query<Site & { publicSettingsJson: string | null; publicSlug: string; isListedRaw: number }, [string]>(
            "SELECT s.id,s.name,s.team_id teamId,s.domain,s.timezone,s.created_at createdAt,s.is_public isPublic,s.public_settings publicSettingsJson,s.public_slug publicSlug,s.is_listed isListedRaw,EXISTS(SELECT 1 FROM demo_datasets d WHERE d.site_id=s.id) isDemo FROM sites s WHERE s.id=?",
        ).get(siteId);
        if (!row) throw new HttpError(404, "Site not found");
        let effectiveRole: string | undefined;
        if (userId) {
            const member = this.sqlite.query<{role:string|null;locked:number},[string,string,string]>(
                "SELECT CASE WHEN m.role='guest' THEN g.role ELSE m.role END role,(t.require_two_factor=1 AND u.two_factor_enabled=0) locked FROM memberships m JOIN teams t ON t.id=m.team_id JOIN user u ON u.id=m.user_id LEFT JOIN site_grants g ON g.user_id=m.user_id AND g.site_id=? WHERE m.team_id=? AND m.user_id=?",
            ).get(siteId, row.teamId, userId);
            effectiveRole = member?.role ?? undefined;
            // A member the team's two-factor requirement refuses reads a public site as any
            // visitor does; a private one says what is missing instead of "not found".
            if (effectiveRole && member!.locked && !isMachine()) {
                if (!row.isPublic) throw twoFactorRequiredError();
                effectiveRole = undefined;
            }
        }
        if (!effectiveRole && !row.isPublic) throw new HttpError(userId ? 404 : 401, userId ? "Site not found" : "Please sign in");
        const { publicSettingsJson, publicSlug, isListedRaw, ...siteRow } = row;
        const publicSettings = publicSettingsJson ? validPublicSettings(JSON.parse(publicSettingsJson)) : defaultPublicSettings();
        const publicPath = publicSettings.hideName || !isListedRaw ? `share/${publicSlug}` : siteRow.domain;
        return { ...siteRow, publicAccess: !effectiveRole, publicSettings, publicPath, routeKey: effectiveRole ? siteRow.domain : publicPath, isListed: !!isListedRaw, isPublic: !!siteRow.isPublic, isDemo: !!siteRow.isDemo, canEdit: !!effectiveRole && effectiveRole !== "viewer", canManage: ["owner","admin"].includes(effectiveRole || "") };
    }
    publicSites(): Site[] {
        return this.sqlite.query<Site & { publicSettingsJson: string | null; publicSlug: string; isListedRaw: number }, []>(
            "SELECT s.id,s.name,s.team_id teamId,s.domain,s.timezone,s.created_at createdAt,s.is_public isPublic,s.public_settings publicSettingsJson,s.public_slug publicSlug,s.is_listed isListedRaw,EXISTS(SELECT 1 FROM demo_datasets d WHERE d.site_id=s.id) isDemo FROM sites s WHERE s.is_public=1 AND s.is_listed=1 ORDER BY s.created_at",
        ).all().map((row) => {
            const { publicSettingsJson, publicSlug, isListedRaw, ...siteRow } = row;
            const publicSettings = publicSettingsJson ? validPublicSettings(JSON.parse(publicSettingsJson)) : defaultPublicSettings();
            const publicPath = publicSettings.hideName || !isListedRaw ? `share/${publicSlug}` : siteRow.domain;
            return this.publicSiteView({
                ...siteRow,
                publicAccess: true,
                publicSettings,
                publicPath,
                routeKey: publicPath,
                isListed: !!isListedRaw,
                isPublic: !!siteRow.isPublic,
                isDemo: !!siteRow.isDemo,
                canEdit: false,
                canManage: false,
            });
        });
    }
    /** Only this projection may leave report endpoints; internal routing keeps the real tenant/domain. */
    publicSiteView(site: Site): Site {
        if (!site.publicAccess) return site;
        const hidden = site.publicSettings?.hideName;
        return { ...site, teamId: "public", name: hidden ? site.publicSettings!.label : site.name,
          domain: hidden ? site.publicSettings!.label : site.domain, createdAt: 0, isDemo: false };
    }
    resolveReportSite(key: string): {id:string} | null {
        // Existing domain routes take precedence. Short share IDs have their own
        // /share/:id namespace and must not shadow a registered hostname.
        return this.resolveDomain(key) || this.resolveSharedSite(key);
    }
    resolveSharedSite(key: string): {id:string} | null {
        return this.sqlite.query<{id:string},[string,string]>("SELECT id FROM sites WHERE public_slug=? UNION ALL SELECT site_id id FROM site_share_aliases WHERE slug=? LIMIT 1").get(key, key);
    }
    setSiteVisibility(userId: string, siteId: string, isPublic: unknown, settings?: unknown, isListed?: unknown) {
        const site = this.site(userId, siteId);
        this.requireTeamAdmin(userId, site.teamId);
        if (typeof isPublic !== "boolean") throw new HttpError(400, "Invalid visibility");
        const policy = settings === undefined ? this.reportSite(userId, siteId).publicSettings! : validPublicSettings(settings);
        if (isListed !== undefined && typeof isListed !== "boolean") throw new HttpError(400, "Invalid directory visibility");
        if (isListed === true && !isPublic) throw new HttpError(400, "Enable public sharing before publishing to Explore");
        const listed = !!isPublic && (isListed ?? this.reportSite(userId, siteId).isListed ?? false);
        this.sqlite.query("UPDATE sites SET is_public=?,is_listed=?,public_settings=?,public_slug=COALESCE(public_slug,?) WHERE id=?")
          .run(isPublic ? 1 : 0, listed ? 1 : 0, JSON.stringify(policy), uniqueSlug(this.sqlite, "site"), siteId);
        this.bumpIngestRevision();
        return this.reportSite(userId, siteId);
    }

	funnels(userId: string | null, siteId: string, allowPublic = false): Funnel[] {
		if (allowPublic) this.reportSite(userId, siteId);
        else this.site(userId!, siteId);
		return this.sqlite
			.query<any, [string]>(
				"SELECT f.id,f.name,f.version,f.archived,v.definition FROM funnels f JOIN funnel_versions v ON v.funnel_id=f.id AND v.version=f.version WHERE f.site_id=? AND f.archived=0 ORDER BY f.created_at",
			)
			.all(siteId)
			.map((f) => ({
				...f,
				archived: !!f.archived,
				definition: JSON.parse(f.definition),
			}));
	}
	saveFunnel(
		userId: string,
		siteId: string,
		input: {
			id?: string;
			version?: number;
			name: unknown;
			definition: unknown;
		},
	): Funnel {
		this.site(userId, siteId, true);
		const name = string(input.name, "funnel name"),
			definition = validFunnel(input.definition),
			id = input.id || crypto.randomUUID();
		return this.sqlite.transaction(() => {
			let version = 1;
			if (input.id) {
				const existing = this.sqlite
					.query<{ version: number }, [string, string]>(
						"SELECT version FROM funnels WHERE id=? AND site_id=? AND archived=0",
					)
					.get(id, siteId);
				if (!existing) throw new HttpError(404, "Funnel not found");
				if (input.version !== existing.version)
					throw new HttpError(
						409,
						"This funnel changed. Reload before saving.",
					);
				version = existing.version + 1;
				this.sqlite
					.query("UPDATE funnels SET name=?,version=? WHERE id=?")
					.run(name, version, id);
			} else
				this.sqlite
					.query("INSERT INTO funnels VALUES (?,?,?,?,0,?)")
					.run(id, siteId, name, version, Date.now());
			this.sqlite
				.query("INSERT INTO funnel_versions VALUES (?,?,?,?)")
				.run(id, version, JSON.stringify(definition), Date.now());
			return { id, name, definition, version, archived: false };
		})();
	}
	archiveFunnel(userId: string, siteId: string, id: string) {
		this.site(userId, siteId, true);
		if (
			!this.sqlite
				.query(
					"UPDATE funnels SET archived=1 WHERE site_id=? AND id=? AND archived=0",
				)
				.run(siteId, id).changes
		)
			throw new HttpError(404, "Funnel not found");
		return { archived: true };
	}
	nextSequence(): string {
		if (this.sequenceNext > this.sequenceEnd) {
			const end = this.sqlite
				.query<{ value: number }, [number]>(
					"UPDATE counters SET value=value+? WHERE name='ingress' RETURNING value",
				)
				.get(ControlDatabase.SEQUENCE_BLOCK)!.value;
			this.sequenceNext = end - ControlDatabase.SEQUENCE_BLOCK + 1;
			this.sequenceEnd = end;
		}
		return String(this.sequenceNext++);
	}
	/** Reserves `count` consecutive ingress sequence values for an intake replica; returns the last. */
	reserveSequence(count: number): number {
		if (!Number.isSafeInteger(count) || count < 1) throw new Error("Invalid sequence reservation");
		// Allocate directly from SQLite without flushing the primary's local 1000-block cache;
		// ranges are strictly disjoint because the counter already reflects the primary's reserved end.
		return this.sqlite
			.query<{ value: number }, [number]>(
				"UPDATE counters SET value=value+? WHERE name='ingress' RETURNING value",
			)
			.get(count)!.value;
	}
	salts(now: number): [string, string] {
		const dayIndex = Math.floor(now / 86400000);
		const cachedPair = this.saltPairCache.get(dayIndex);
		if (cachedPair) {
			this.saltPairCache.delete(dayIndex);
			this.saltPairCache.set(dayIndex, cachedPair);
			return cachedPair;
		}
		const today = new Date(dayIndex * 86400000).toISOString().slice(0, 10);
		const yesterday = new Date((dayIndex - 1) * 86400000).toISOString().slice(0, 10);
		const retainFrom = new Date((dayIndex - 2) * 86400000).toISOString().slice(0, 10);
		// Retain day >= currentDay - 2 (2-day window) so delayed retries crossing UTC midnight
		// never resurrect a pruned D-1 salt with a fresh random value.
		if (!this.saltPrunedBefore || retainFrom > this.saltPrunedBefore) {
			this.sqlite.query("DELETE FROM daily_salts WHERE day < ?").run(retainFrom);
			this.saltPrunedBefore = retainFrom;
			for (const day of this.saltByDay.keys()) {
				if (day < retainFrom) this.saltByDay.delete(day);
			}
			for (const cachedDay of this.saltPairCache.keys()) {
				if (cachedDay < dayIndex - 1) this.saltPairCache.delete(cachedDay);
			}
		}
		const resolveDay = (day: string) => {
			const cached = this.saltByDay.get(day);
			if (cached) return cached;
			const found = this.sqlite
				.query<{ salt: string }, [string]>("SELECT salt FROM daily_salts WHERE day=?")
				.get(day);
			if (found) {
				this.saltByDay.set(day, found.salt);
				return found.salt;
			}
			// INSERT OR IGNORE + SELECT avoids SQLITE_CONSTRAINT_PRIMARYKEY across concurrent connections.
			const candidate = randomBytes(32).toString("hex");
			this.sqlite
				.query("INSERT OR IGNORE INTO daily_salts VALUES (?,?)")
				.run(day, candidate);
			const stored = this.sqlite
				.query<{ salt: string }, [string]>("SELECT salt FROM daily_salts WHERE day=?")
				.get(day)!;
			this.saltByDay.set(day, stored.salt);
			return stored.salt;
		};
		const pair: [string, string] = [resolveDay(today), resolveDay(yesterday)];
		if (this.saltByDay.size > 8) {
			for (const day of this.saltByDay.keys()) {
				if (this.saltByDay.size <= 8) break;
				if (day !== today && day !== yesterday) this.saltByDay.delete(day);
			}
		}
		this.saltPairCache.delete(dayIndex);
		this.saltPairCache.set(dayIndex, pair);
		while (this.saltPairCache.size > 4) {
			this.saltPairCache.delete(this.saltPairCache.keys().next().value!);
		}
		return pair;
	}
}
