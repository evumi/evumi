import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlDatabase, forgetSdkConsentVersion, perDomainGrantsVersion } from "./index";
import { integrationGrant, upsertIntegrationGrant } from "./integration-grants";

const grantInput = (siteHint: string, siteIds: string[], teamId: string) => ({
  teamId, clientId: "client", siteIds, siteHint, scopes: ["reports:read"], approvedBy: "owner", now: 1,
});

test("grants are kept per host domain and the migration keeps existing grants", () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-grants-"));
  const path = join(dir, "control.sqlite");
  try {
    let db = new ControlDatabase(path);
    db.sqlite.query("INSERT INTO user(id,name,email,created_at,updated_at) VALUES ('owner','Owner','owner@example.test',0,0)").run();
    const team = db.createTeam("owner", "First");
    const a = db.createSite("owner", team.id, "a.test", "UTC");
    const b = db.createSite("owner", team.id, "b.test", "UTC");
    db.sqlite.query("INSERT INTO oauthClient(id,clientId,redirectUris) VALUES ('client','client','[]')").run();
    // Recreate the preceding schema: one grant per team and client.
    db.sqlite.exec(`
      DROP TABLE integration_grants;
      CREATE TABLE integration_grants (id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL REFERENCES oauthClient(clientId) ON DELETE CASCADE, site_ids TEXT NOT NULL, scopes TEXT NOT NULL,
        approved_by TEXT REFERENCES user(id) ON DELETE SET NULL, approved_at INTEGER NOT NULL, revoked_at INTEGER,
        last_used_at INTEGER, site_hint TEXT, UNIQUE(team_id, client_id));
      DELETE FROM schema_migrations WHERE version>=${perDomainGrantsVersion};
    `);
    db.sqlite.query("INSERT INTO integration_grants VALUES ('ig_old',?,'client',?,'reports:read','owner',1,NULL,5,'a.test')")
      .run(team.id, JSON.stringify([a.id]));
    db.close();

    db = new ControlDatabase(path);
    expect(integrationGrant(db, "ig_old")).toMatchObject({ siteIds: [a.id], siteHint: "a.test", lastUsedAt: 5 });
    // Consenting for the same domain reuses its grant; another domain gets its own.
    expect(upsertIntegrationGrant(db, grantInput("a.test", [a.id], team.id))).toBe("ig_old");
    const other = upsertIntegrationGrant(db, grantInput("b.test", [b.id], team.id));
    expect(other).not.toBe("ig_old");
    expect(integrationGrant(db, "ig_old")!.siteIds).toEqual([a.id]);
    expect(integrationGrant(db, other)!.siteIds).toEqual([b.id]);
    expect(db.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the upgrade forgets remembered consent of SDK clients only", () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-consent-"));
  const path = join(dir, "control.sqlite");
  try {
    let db = new ControlDatabase(path);
    db.sqlite.query("INSERT INTO user(id,name,email,created_at,updated_at) VALUES ('owner','Owner','owner@example.test',0,0)").run();
    const team = db.createTeam("owner", "First");
    db.sqlite.exec(`INSERT INTO oauthClient(id,clientId,redirectUris) VALUES ('client','client','[]'), ('mcp','mcp','[]');
      DELETE FROM schema_migrations WHERE version=${forgetSdkConsentVersion};`);
    upsertIntegrationGrant(db, grantInput("a.test", [], team.id));
    const consent = db.sqlite.query('INSERT INTO "oauthConsent"(id,"clientId","userId",scopes,"createdAt","updatedAt") VALUES (?,?,\'owner\',\'[]\',0,0)');
    consent.run("c_sdk", "client");
    consent.run("c_mcp", "mcp");
    db.close();

    db = new ControlDatabase(path);
    expect(db.sqlite.query<{ id: string }, []>('SELECT id FROM "oauthConsent"').all().map((r) => r.id)).toEqual(["c_mcp"]);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
