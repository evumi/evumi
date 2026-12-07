import { expect, test } from "bun:test";
import { ControlDatabase, excludes, savePreferences, updateGeneral } from "@evumi/db";
import { localIngestSource } from "./ingest";

test("localIngestSource caches domain and preference lookups with zero SQLite reads in steady state and invalidates immediately on edits", () => {
  const db = new ControlDatabase(":memory:");
  try {
    db.sqlite
      .query("INSERT INTO user(id,name,email,created_at,updated_at) VALUES ('owner','Owner','owner@test.local',1,1)")
      .run();
    const team = db.createTeam("owner", "Cache Team");
    const site = db.createSite("owner", team.id, "cached.test", "UTC");
    savePreferences(db, "owner", site.id, {
      blockedIPs: ["203.0.113.0/24"],
      blockedPages: ["/admin*"],
      blockedHostnames: ["*.staging.cached.test"],
      blockedCountries: ["AQ"],
    });

    const source = localIngestSource(db);

    let sqliteQueries = 0;
    const origQuery = db.sqlite.query.bind(db.sqlite);
    db.sqlite.query = ((...args: Parameters<typeof origQuery>) => {
      sqliteQueries++;
      return origQuery(...args);
    }) as typeof db.sqlite.query;

    // Cold lookup populates caches.
    const firstSite = source.resolveDomain("cached.test");
    expect(firstSite?.id).toBe(site.id);
    expect(source.resolveDomain("unknown.test")).toBeNull();
    const firstPrefs = source.preferences(site.id);
    const queriesAfterWarmup = sqliteQueries;
    expect(queriesAfterWarmup).toBeGreaterThan(0);

    // Steady state: repeated hits (and misses!) perform zero SQLite reads and return the same
    // SitePreferences reference so compiled exclusions hit the WeakMap cache.
    for (let i = 0; i < 100; i++) {
      expect(source.resolveDomain("cached.test")?.id).toBe(site.id);
      expect(source.resolveDomain("unknown.test")).toBeNull();
      const cachedPrefs = source.preferences(site.id);
      expect(cachedPrefs).toBe(firstPrefs);
      expect(
        excludes(cachedPrefs, { pathname: "/admin/users", hostname: "cached.test" }, "198.51.100.5"),
      ).toBe(true);
      expect(
        excludes(cachedPrefs, { pathname: "/", hostname: "app.staging.cached.test" }, "198.51.100.5"),
      ).toBe(true);
      expect(
        excludes(cachedPrefs, { pathname: "/", hostname: "cached.test", country: "AQ" }, "198.51.100.5"),
      ).toBe(true);
      expect(
        excludes(cachedPrefs, { pathname: "/", hostname: "cached.test" }, "203.0.113.42"),
      ).toBe(true);
      expect(
        excludes(cachedPrefs, { pathname: "/home", hostname: "cached.test", country: "US" }, "198.51.100.5"),
      ).toBe(false);
    }
    expect(sqliteQueries).toBe(queriesAfterWarmup);

    // Preference update invalidates immediately (zero stale reads).
    savePreferences(db, "owner", site.id, { collectionEnabled: false, blockedIPs: [] });
    const updatedPrefs = source.preferences(site.id);
    expect(updatedPrefs).not.toBe(firstPrefs);
    expect(updatedPrefs.collectionEnabled).toBe(false);
    expect(
      excludes(updatedPrefs, { pathname: "/home", hostname: "cached.test" }, "198.51.100.5"),
    ).toBe(true);

    // Domain rename invalidates cached negative lookup for the new domain immediately.
    expect(source.resolveDomain("renamed.test")).toBeNull();
    updateGeneral(db, "owner", site.id, { domain: "renamed.test" });
    expect(source.resolveDomain("renamed.test")?.id).toBe(site.id);
    expect(source.resolveDomain("cached.test")?.id).toBe(site.id);

    // New site creation invalidates cached negative lookup immediately.
    expect(source.resolveDomain("brand-new.test")).toBeNull();
    const created = db.createSite("owner", team.id, "brand-new.test", "UTC");
    expect(source.resolveDomain("brand-new.test")?.id).toBe(created.id);
  } finally {
    db.close();
  }
});

test("localIngestSource keeps its negative domain cache bounded under unknown-domain floods", () => {
  const db = new ControlDatabase(":memory:");
  try {
    const source = localIngestSource(db);
    let sqliteQueries = 0;
    const origQuery = db.sqlite.query.bind(db.sqlite);
    db.sqlite.query = ((...args: Parameters<typeof origQuery>) => {
      sqliteQueries++;
      return origQuery(...args);
    }) as typeof db.sqlite.query;

    // Insert 1024 + 50 distinct unknown domains; the oldest ones must be evicted.
    for (let i = 0; i < 1074; i++) expect(source.resolveDomain(`spam-${i}.test`)).toBeNull();
    const afterFlood = sqliteQueries;
    // Domain 1073 is still cached (zero SQLite read).
    expect(source.resolveDomain("spam-1073.test")).toBeNull();
    expect(sqliteQueries).toBe(afterFlood);
    // Domain 0 was evicted (triggers a SQLite read).
    expect(source.resolveDomain("spam-0.test")).toBeNull();
    expect(sqliteQueries).toBe(afterFlood + 1);
  } finally {
    db.close();
  }
});
