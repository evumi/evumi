import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlDatabase } from "./index";

test("v12 organization upgrade preserves team, site, membership and session identities", () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-upgrade-")), path = join(dir, "control.sqlite");
  try {
    const old = new Database(path);
    old.exec(`
      CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      CREATE TABLE user(id TEXT PRIMARY KEY);
      CREATE TABLE teams(id TEXT PRIMARY KEY,name TEXT NOT NULL,created_at INTEGER NOT NULL);
      CREATE TABLE memberships(team_id TEXT REFERENCES teams(id),user_id TEXT REFERENCES user(id),role TEXT NOT NULL,PRIMARY KEY(team_id,user_id));
      CREATE TABLE session(id TEXT PRIMARY KEY,user_id TEXT REFERENCES user(id),token TEXT NOT NULL);
      CREATE TABLE sites(id TEXT PRIMARY KEY,team_id TEXT REFERENCES teams(id),domain TEXT NOT NULL);
      CREATE TABLE google_oauth_states(state_hash TEXT PRIMARY KEY,user_id TEXT,site_id TEXT,verifier TEXT,expires_at INTEGER,purpose TEXT);
      CREATE TABLE site_grants(site_id TEXT REFERENCES sites(id),user_id TEXT REFERENCES user(id),role TEXT NOT NULL,PRIMARY KEY(site_id,user_id));
      INSERT INTO user VALUES ('owner'),('guest');
      INSERT INTO teams VALUES ('original-team','Original team',1000);
      INSERT INTO memberships VALUES ('original-team','owner','owner'),('original-team','guest','guest');
      INSERT INTO session VALUES ('original-session','owner','original-token');
      INSERT INTO sites VALUES ('original-site','original-team','private.test');
      INSERT INTO site_grants VALUES ('original-site','guest','viewer');
    `);
    for (let version = 1; version <= 12; version++) old.query("INSERT INTO schema_migrations VALUES (?,0)").run(version);
    old.close();
    for (let attempt = 0; attempt < 2; attempt++) {
      const db = new ControlDatabase(path);
      expect(db.sqlite.query("SELECT id,name,slug FROM teams").get()).toEqual({ id: "original-team", name: "Original team", slug: expect.stringMatching(/^[a-z0-9]{6}$/) });
      expect(db.teamBySlug("owner", "team-6f726967696e616c2d7465616d").id).toBe("original-team");
      expect(db.sqlite.query("SELECT id,user_id,token,active_organization_id FROM session").get()).toEqual({ id: "original-session", user_id: "owner", token: "original-token", active_organization_id: null });
      expect(db.sqlite.query("SELECT id,team_id,is_public FROM sites").get()).toEqual({ id: "original-site", team_id: "original-team", is_public: 0 });
      expect(db.sqlite.query("SELECT role,created_at FROM memberships WHERE user_id='owner'").get()).toEqual({ role: "owner", created_at: 1000 });
      expect(db.sqlite.query("SELECT COUNT(*) n FROM site_grants").get()).toEqual({ n: 1 });
      expect(db.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
      db.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
