import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlDatabase, uniqueSlug, validateTeamSlug } from "./index";

function owner(db: ControlDatabase) {
  db.sqlite.query("INSERT INTO user(id,name,email,created_at,updated_at) VALUES ('owner','Owner','owner@example.test',0,0)").run();
  const team = db.createTeam("owner", "First");
  const site = db.createSite("owner", team.id, "first.test", "UTC");
  return { team, site };
}

test("migration shortens existing URLs atomically, retains aliases and never publishes existing shares", () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-directory-"));
  const path = join(dir, "control.sqlite");
  try {
    let db = new ControlDatabase(path);
    const {team,site} = owner(db);
    db.setSiteVisibility("owner", site.id, true);
    // Recreate the preceding schema and its long URLs using an isolated fixture.
    db.sqlite.exec(`
      DROP TRIGGER team_slug_insert_guard; DROP TRIGGER team_slug_update_guard;
      DROP TRIGGER team_slug_insert_alias; DROP TRIGGER team_slug_update_alias;
      DROP TABLE team_slug_aliases; DROP TABLE site_share_aliases;
      ALTER TABLE sites DROP COLUMN is_listed;
      DELETE FROM schema_migrations WHERE version=19;
      UPDATE teams SET slug='team-legacy-url';
      UPDATE sites SET public_slug='share-1234567890abcdef1234567890abcdef';
    `);
    db.close();
    db = new ControlDatabase(path);
    const shortTeam = db.teams("owner")[0]!.slug;
    const shortShare = db.reportSite(null, site.id).publicPath!;
    expect(shortTeam).toMatch(/^[a-z0-9]{6}$/);
    expect(shortShare).toMatch(/^share\/[a-z0-9]{6}$/);
    expect(db.teamBySlug("owner", "team-legacy-url")).toEqual({id:team.id,slug:shortTeam});
    expect(db.resolveReportSite("share-1234567890abcdef1234567890abcdef")?.id).toBe(site.id);
    expect(db.publicSites()).toEqual([]);
    expect(db.reportSite(null,site.id).isPublic).toBe(true);
    expect(db.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    db.close();
    db = new ControlDatabase(path);
    expect(db.teams("owner")[0]!.slug).toBe(shortTeam);
    expect(db.reportSite(null,site.id).publicPath).toBe(shortShare);
    db.close();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test("renamed team URLs remain reserved and cannot bypass membership", () => {
  const db = new ControlDatabase(":memory:");
  try {
    const {team} = owner(db), old = db.teams("owner")[0]!.slug;
    validateTeamSlug(db.sqlite,"abc123",team.id);
    db.sqlite.query("UPDATE teams SET slug='abc123' WHERE id=?").run(team.id);
    expect(db.teamBySlug("owner",old)).toEqual({id:team.id,slug:"abc123"});
    expect(() => db.teamBySlug("outsider",old)).toThrow("Team not found");
    const second = db.createTeam("owner","Second");
    for (const slug of [old,"abc123"]) {
      expect(() => validateTeamSlug(db.sqlite,slug,second.id)).toThrow("already in use");
      expect(() => db.sqlite.query("UPDATE teams SET slug=? WHERE id=?").run(slug,second.id)).toThrow();
    }
    for (const slug of ["abcd", "evumi", "myteam2026", "a".repeat(64)])
      expect(validateTeamSlug(db.sqlite,slug,team.id)).toBe(slug);
    for (const slug of ["abc", "ABC123", "../abc", "abcdé1", "a".repeat(65), "admin", "super", "root", "system", "public", "sites", "teams", "share", "settings", "login"])
      expect(() => validateTeamSlug(db.sqlite,slug,team.id)).toThrow();
    let calls=0;
    expect(uniqueSlug(db.sqlite,"team",() => ++calls===1 ? old : "new123")).toBe("new123");
    expect(calls).toBe(2);
    let reservedCalls=0;
    expect(uniqueSlug(db.sqlite,"team",() => ++reservedCalls===1 ? "system" : "safe12")).toBe("safe12");
  } finally { db.close(); }
});

test("custom team URLs survive database reopen and retain all previous redirects", () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-custom-team-url-"));
  const path = join(dir, "control.sqlite");
  let db = new ControlDatabase(path);
  try {
    const {team} = owner(db);
    const original = db.teams("owner")[0]!.slug;
    for (const slug of ["four", "myteam2026", "a".repeat(64)]) {
      validateTeamSlug(db.sqlite, slug, team.id);
      db.sqlite.query("UPDATE teams SET slug=? WHERE id=?").run(slug,team.id);
      db.close();
      db = new ControlDatabase(path);
      expect(db.teams("owner")[0]!.slug).toBe(slug);
      expect(db.teamBySlug("owner", original)).toEqual({id:team.id,slug});
      expect(db.teamBySlug("owner", "four")).toEqual({id:team.id,slug});
    }
  } finally { db.close(); rmSync(dir,{recursive:true,force:true}); }
});

test("Explore is an explicit opt-in; unpublishing preserves sharing, disabling sharing revokes both", () => {
  const db = new ControlDatabase(":memory:");
  try {
    const {team,site} = owner(db);
    const publicSite = db.setSiteVisibility("owner",site.id,true);
    expect(publicSite.isListed).toBe(false);
    expect(db.publicSites()).toEqual([]);
    expect(() => db.setSiteVisibility("owner",site.id,false,undefined,true)).toThrow();
    db.setSiteVisibility("owner",site.id,true,undefined,true);
    expect(db.publicSites().map(s=>s.id)).toEqual([site.id]);
    db.setSiteVisibility("owner",site.id,true,undefined,false);
    expect(db.publicSites()).toEqual([]);
    expect(db.reportSite(null,site.id).publicPath).toBe(publicSite.publicPath);
    db.setSiteVisibility("owner",site.id,true,undefined,true);
    db.setSiteVisibility("owner",site.id,false);
    expect(db.publicSites()).toEqual([]);
    expect(() => db.reportSite(null,site.id)).toThrow();
    db.setSiteVisibility("owner",site.id,true);
    expect(db.publicSites()).toEqual([]);
    const other = db.createTeam("owner","Another");
    expect(() => db.createSite("owner",other.id,site.domain,"UTC")).toThrow("already registered");
    expect(db.sites("owner",team.id)).toHaveLength(1);
  } finally { db.close(); }
});

test("short sharing IDs cannot shadow an existing domain route", () => {
  const db = new ControlDatabase(":memory:");
  try {
    const {team,site} = owner(db);
    const slug = db.reportSite("owner",site.id).publicPath!.split("/")[1]!;
    const sameName = db.createSite("owner",team.id,slug,"UTC");
    expect(db.resolveReportSite(slug)?.id).toBe(sameName.id);
    expect(db.resolveSharedSite(slug)?.id).toBe(site.id);
  } finally { db.close(); }
});
