import { expect, test } from "bun:test";
import { ControlDatabase, oidcSingleLinkVersion } from "./index";
test("roles isolate guests, reject viewer writes and preserve the last owner", () => {
  const db = new ControlDatabase(":memory:");
  try {
    for (const id of ["owner", "viewer", "guest", "outsider"])
      db.sqlite
        .query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,0,NULL,0,0)")
        .run(id, id, `${id}@example.test`);
    const team = db.createTeam("owner", "Team");
    db.sqlite
      .query("INSERT INTO memberships(team_id,user_id,role) VALUES (?,?,?)")
      .run(team.id, "viewer", "viewer");
    db.sqlite
      .query("INSERT INTO memberships(team_id,user_id,role) VALUES (?,?,?)")
      .run(team.id, "guest", "guest");
    const a = db.createSite("owner", team.id, "example.com", "UTC");
    const b = db.createSite("owner", team.id, "other.com", "UTC");
    db.sqlite
      .query("INSERT INTO site_grants VALUES (?,?,?)")
      .run(a.id, "guest", "editor");
    expect(db.site("guest", a.id, true).id).toBe(a.id);
    expect(() => db.site("guest", b.id)).toThrow();
    expect(db.sites("guest", team.id)).toHaveLength(1);
    expect(() => db.site("viewer", a.id, true)).toThrow();
    expect(() => db.site("outsider", a.id)).toThrow();
    expect(() => db.updateRole("owner", team.id, "owner", "viewer")).toThrow(
      "at least one owner",
    );
  } finally {
    db.close();
  }
});
test("funnel edits are immutable versions, reject stale writers and enforce site access", () => {
  const db = new ControlDatabase(":memory:");
  try {
    for (const id of ["owner", "viewer"])
      db.sqlite
        .query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,0,NULL,0,0)")
        .run(id, id, `${id}@test.local`);
    const team = db.createTeam("owner", "Funnels"),
      site = db.createSite("owner", team.id, "funnels.test", "UTC");
    db.sqlite
      .query("INSERT INTO memberships(team_id,user_id,role) VALUES (?,?,?)")
      .run(team.id, "viewer", "viewer");
    const definition = {
      mode: "sequential",
      counting: "sessions",
      windowMinutes: 0,
      steps: ["A", "B"].map((value) => ({
        name: value,
        kind: "event",
        value,
        match: "exact",
      })),
    };
    const original = db.saveFunnel("owner", site.id, {
      name: "Flow",
      definition,
    });
    const updated = db.saveFunnel("owner", site.id, {
      ...original,
      name: "New flow",
    });
    expect(updated.version).toBe(2);
    expect(
      db.sqlite
        .query<{ n: number }, []>("SELECT count(*) n FROM funnel_versions")
        .get()?.n,
    ).toBe(2);
    expect(() =>
      db.saveFunnel("owner", site.id, { ...original, name: "Stale" }),
    ).toThrow("Reload");
    expect(() =>
      db.saveFunnel("viewer", site.id, { name: "Forbidden", definition }),
    ).toThrow();
    expect(() => db.archiveFunnel("viewer", site.id, original.id)).toThrow();
    expect(db.sites("viewer", team.id)[0]?.canEdit).toBe(false);
    db.archiveFunnel("owner", site.id, original.id);
    expect(db.funnels("owner", site.id)).toEqual([]);
  } finally {
    db.close();
  }
});

import {
  sitePreferences,
  savePreferences,
  excludes,
  updateGeneral,
  saveGoal,
  deleteGoal,
  saveSiteMember,
  removeSiteMember,
  siteMembers,
} from "./settings";
test("site settings preserve domain aliases and enforce admin and site boundaries", () => {
  const db = new ControlDatabase(":memory:");
  try {
    for (const id of ["owner", "viewer", "editor", "other"])
      db.sqlite
        .query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,0,NULL,0,0)")
        .run(id, id, `${id}@test.local`);
    const team = db.createTeam("owner", "Settings"),
      site = db.createSite("owner", team.id, "settings.test", "UTC");
    db.sqlite
      .query("INSERT INTO memberships(team_id,user_id,role) VALUES (?,?,?)")
      .run(team.id, "viewer", "viewer");
    db.sqlite
      .query("INSERT INTO memberships(team_id,user_id,role) VALUES (?,?,?)")
      .run(team.id, "editor", "editor");
    expect(() =>
      updateGeneral(db, "editor", site.id, { domain: "renamed.test" }),
    ).toThrow("administrator");
    expect(() =>
      savePreferences(db, "viewer", site.id, { collectionEnabled: false }),
    ).toThrow("administrator");
    const updated = updateGeneral(db, "owner", site.id, {
      domain: "renamed.test",
      timezone: "Asia/Shanghai",
    });
    expect(updated.timezone).toBe("Asia/Shanghai");
    expect(db.resolveDomain("settings.test")?.id).toBe(site.id);
    expect(db.resolveDomain("renamed.test")?.id).toBe(site.id);
    const other = db.createSite("owner", team.id, "other.test", "UTC");
    expect(() =>
      updateGeneral(db, "owner", site.id, { domain: other.domain }),
    ).toThrow("其他站点");
    const prefs = savePreferences(db, "owner", site.id, {
      blockedIPs: ["192.0.2.0/24", "2001:db8::/32"],
      blockedPages: ["/admin/*"],
      blockedHostnames: ["*.staging.test"],
    });
    expect(
      excludes(
        prefs,
        { pathname: "/home", hostname: "live.test" },
        "192.0.2.100",
      ),
    ).toBe(true);
    expect(
      excludes(
        prefs,
        { pathname: "/home", hostname: "live.test" },
        "2001:db8::1",
      ),
    ).toBe(true);
    expect(
      excludes(
        prefs,
        { pathname: "/admin/home", hostname: "live.test" },
        "127.0.0.1",
      ),
    ).toBe(true);
    expect(
      excludes(
        prefs,
        { pathname: "/home", hostname: "a.staging.test" },
        "127.0.0.1",
      ),
    ).toBe(true);
    expect(
      excludes(
        prefs,
        { pathname: "/administrator", hostname: "live.test" },
        "192.0.3.1",
      ),
    ).toBe(false);
    expect(() =>
      savePreferences(db, "owner", site.id, { blockedIPs: ["192.0.2.1/99"] }),
    ).toThrow("CIDR");
    expect(sitePreferences(db, other.id).blockedIPs).toEqual([]);
    const goal = saveGoal(db, "editor", site.id, {
      name: "Signup",
      kind: "event",
      value: "Signup",
    });
    expect(
      saveGoal(db, "editor", site.id, { ...goal, name: "注册" }, goal.id).name,
    ).toBe("注册");
    expect(() => deleteGoal(db, "viewer", site.id, goal.id)).toThrow();
    expect(() => deleteGoal(db, "owner", other.id, goal.id)).toThrow(
      "not found",
    );
    deleteGoal(db, "owner", site.id, goal.id);
    saveSiteMember(db, "owner", site.id, {
      email: "other@test.local",
      role: "viewer",
    });
    expect(db.site("other", site.id).id).toBe(site.id);
    expect(() => db.site("other", other.id)).toThrow();
    expect(
      siteMembers(db, "owner", site.id).find((x) => x.id === "other")?.scope,
    ).toBe("site");
    removeSiteMember(db, "owner", site.id, "other");
    expect(() => db.site("other", site.id)).toThrow();
  } finally {
    db.close();
  }
});
test("replica sequence reservations allocate disjoint ranges without flushing primary's 1000-block cache", () => {
  const db = new ControlDatabase(":memory:");
  try {
    // Primary reserves block [1..1000] and hands out "1".
    expect(db.nextSequence()).toBe("1");
    // Replica reserves [1001..2000] directly in SQLite without invalidating primary's local block!
    expect(db.reserveSequence(1000)).toBe(2000);
    // Primary continues seamlessly from its cached [2..1000] block.
    expect(db.nextSequence()).toBe("2");
    expect(db.reserveSequence(1)).toBe(2001);
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(() => db.reserveSequence(bad)).toThrow();
    expect(db.nextSequence()).toBe("3");
    // Exhaust primary's remaining cached block [4..1000]; next block jumps cleanly past 2001 -> 2002.
    for (let i = 4; i <= 1000; i++) expect(db.nextSequence()).toBe(String(i));
    expect(db.nextSequence()).toBe("2002");
  } finally { db.close(); }
});

test("nextSequence reserves blocks of 1000 in SQLite and stays strictly monotonic across graceful and crash reopens", async () => {
  const { mkdtempSync, rmSync, copyFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "evumi-seq-batch-"));
  const path = join(dir, "control.sqlite");
  const crashCopy = join(dir, "crash.sqlite");
  let db: ControlDatabase | undefined;
  let crashed: ControlDatabase | undefined;
  try {
    db = new ControlDatabase(path);
    const counter = (target: ControlDatabase) =>
      (target.sqlite.query("SELECT value FROM counters WHERE name='ingress'").get() as { value: number }).value;

    expect(db.nextSequence()).toBe("1");
    // First call reserves a full 1000-value block in SQLite.
    expect(counter(db)).toBe(1000);
    for (let i = 2; i <= 1000; i++) expect(db.nextSequence()).toBe(String(i));
    // Still only one SQLite reservation for all 1000 calls.
    expect(counter(db)).toBe(1000);
    // 1001st call reserves the next block of 1000.
    expect(db.nextSequence()).toBe("1001");
    expect(counter(db)).toBe(2000);
    expect(db.nextSequence()).toBe("1002");

    // Simulate an abrupt crash (no close()): checkpoint WAL so the copied file reflects committed state.
    db.sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    copyFileSync(path, crashCopy);
    crashed = new ControlDatabase(crashCopy);
    // After an unclean crash, the reopened DB must strictly exceed every emitted sequence (> 1002).
    expect(Number(crashed.nextSequence())).toBe(2001);
    crashed.close();
    crashed = undefined;

    // Graceful close rewinds unused tail safely and stays strictly monotonic on reopen.
    db.close();
    db = new ControlDatabase(path);
    expect(db.nextSequence()).toBe("1003");
  } finally {
    crashed?.close();
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("salts caches recent UTC days in bounded LRU, keeps 2-day retention across midnight, and handles concurrent connections", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const db1 = new ControlDatabase(":memory:");
  const db2 = new ControlDatabase(":memory:");
  const dir = mkdtempSync(join(tmpdir(), "evumi-salts-concurrent-"));
  const sharedPath = join(dir, "shared.sqlite");
  const connA = new ControlDatabase(sharedPath);
  const connB = new ControlDatabase(sharedPath);
  try {
    const day1 = Date.UTC(2026, 9, 15, 10, 0, 0);
    const day2 = Date.UTC(2026, 9, 16, 0, 1, 0);
    const day3 = Date.UTC(2026, 9, 17, 0, 1, 0);
    const day4 = Date.UTC(2026, 9, 18, 0, 1, 0);

    let queries = 0;
    const origQuery = db1.sqlite.query.bind(db1.sqlite);
    db1.sqlite.query = ((...args: Parameters<typeof origQuery>) => {
      queries++;
      return origQuery(...args);
    }) as typeof db1.sqlite.query;

    const first = db1.salts(day1);
    const afterFirst = queries;
    expect(afterFirst).toBeGreaterThan(0);

    // Repeat calls within the same UTC day hit memory cache with zero SQLite queries.
    for (let i = 0; i < 50; i++) expect(db1.salts(day1 + i * 60_000)).toEqual(first);
    expect(queries).toBe(afterFirst);

    // A separate DB instance never shares another instance's salt cache.
    expect(db2.salts(day1)).not.toEqual(first);

    // Advancing to day2 preserves day1 and day0 (2-day retention window) so late retries
    // crossing UTC midnight NEVER resurrect a pruned D-1 salt with a new random value!
    const second = db1.salts(day2);
    expect(second[1]).toBe(first[0]);
    const afterDay2 = queries;
    expect(afterDay2).toBeGreaterThan(afterFirst);

    // Interleaved midnight traffic alternating day2 and day1 hits the 4-day LRU with ZERO SQLite queries!
    for (let i = 0; i < 10; i++) {
      expect(db1.salts(day1)).toEqual(first);
      expect(db1.salts(day2 + i * 1000)).toEqual(second);
    }
    expect(queries).toBe(afterDay2);

    // Advancing to day3 retains day >= day3 - 2 (Oct 15, 16, 17) and prunes Oct 14.
    db1.salts(day3);
    expect(origQuery("SELECT day FROM daily_salts ORDER BY day").all()).toEqual([
      { day: "2026-10-15" },
      { day: "2026-10-16" },
      { day: "2026-10-17" },
    ]);

    // Advancing to day4 prunes Oct 15 and retains Oct 16, 17, 18.
    db1.salts(day4);
    expect(origQuery("SELECT day FROM daily_salts ORDER BY day").all()).toEqual([
      { day: "2026-10-16" },
      { day: "2026-10-17" },
      { day: "2026-10-18" },
    ]);

    // Two connections sharing the same SQLite file converge on identical salts without constraint errors.
    const aSalts = connA.salts(day1);
    const bSalts = connB.salts(day1);
    expect(bSalts).toEqual(aSalts);
    // Simulate a race where connB inserts after connA already inserted an uncached future day.
    connA.salts(day4);
    expect(connB.salts(day4)).toEqual(connA.salts(day4));
  } finally {
    connA.close();
    connB.close();
    rmSync(dir, { recursive: true, force: true });
    db1.close();
    db2.close();
  }
});

test("ingestRevision increments immediately on site, domain, and preference mutations", () => {
  const db = new ControlDatabase(":memory:");
  try {
    db.sqlite.query("INSERT INTO user(id,name,email,created_at,updated_at) VALUES ('owner','Owner','owner@test.local',1,1)").run();
    const team = db.createTeam("owner", "Team");
    const r0 = db.ingestRevision;
    const site = db.createSite("owner", team.id, "rev.test", "UTC");
    const r1 = db.ingestRevision;
    expect(r1).toBeGreaterThan(r0);
    savePreferences(db, "owner", site.id, { blockedCountries: ["KP"] });
    const r2 = db.ingestRevision;
    expect(r2).toBeGreaterThan(r1);
    updateGeneral(db, "owner", site.id, { domain: "rev2.test" });
    const r3 = db.ingestRevision;
    expect(r3).toBeGreaterThan(r2);
    db.setSiteVisibility("owner", site.id, true);
    expect(db.ingestRevision).toBeGreaterThan(r3);
  } finally {
    db.close();
  }
});

test("idx_account_oidc_user enforces at most one OIDC account per user and migrates idempotently", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "evumi-oidc-idx-"));
  const path = join(dir, "control.sqlite");
  let db: ControlDatabase | undefined;
  try {
    db = new ControlDatabase(path);
    // Replay the migration on an existing database without the index, and again with it present.
    db.sqlite.exec(`DROP INDEX idx_account_oidc_user; DELETE FROM schema_migrations WHERE version=${oidcSingleLinkVersion};`);
    db.close();
    db = new ControlDatabase(path);
    db.sqlite.exec(`DELETE FROM schema_migrations WHERE version=${oidcSingleLinkVersion};`);
    db.close();
    db = new ControlDatabase(path);

    for (const id of ["u1", "u2"]) {
      db.sqlite
        .query("INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,1,0,0)")
        .run(id, id, `${id}@corp.test`);
    }
    const insertAccount = db.sqlite.query(
      "INSERT INTO account(id,account_id,provider_id,user_id,created_at,updated_at) VALUES (?,?,?,?,0,0)",
    );
    insertAccount.run("acc-cred", "u1", "credential", "u1");
    insertAccount.run("acc-oidc-1", "iss|sub-1", "oidc", "u1");
    insertAccount.run("acc-oidc-u2", "iss|sub-2", "oidc", "u2");

    // A second OIDC link for the same user is rejected by SQLite's partial unique index.
    expect(() => insertAccount.run("acc-oidc-dup", "iss|sub-dup", "oidc", "u1")).toThrow(/UNIQUE constraint failed/i);
    // Non-OIDC providers are unaffected by the partial index.
    expect(() => insertAccount.run("acc-other-1", "ext-1", "other", "u1")).not.toThrow();
    expect(() => insertAccount.run("acc-other-2", "ext-2", "other", "u1")).not.toThrow();

    // Upgrading an existing DB that already accumulated duplicate OIDC links deduplicates
    // (keeping the earliest link per user) instead of bricking startup.
    db.sqlite.exec(`DROP INDEX idx_account_oidc_user; DELETE FROM schema_migrations WHERE version=${oidcSingleLinkVersion};`);
    db.sqlite
      .query("INSERT INTO account(id,account_id,provider_id,user_id,created_at,updated_at) VALUES (?,?,?,?,?,?)")
      .run("acc-oidc-later", "iss|sub-later", "oidc", "u1", 5000, 5000);
    db.sqlite
      .query("INSERT INTO account(id,account_id,provider_id,user_id,created_at,updated_at) VALUES (?,?,?,?,?,?)")
      .run("acc-oidc-earlier", "iss|sub-earlier", "oidc", "u2", -100, -100);
    db.close();
    db = new ControlDatabase(path);
    const remaining = db.sqlite
      .query<{ user_id: string; id: string }, []>(
        "SELECT user_id, id FROM account WHERE provider_id='oidc' ORDER BY user_id",
      )
      .all();
    expect(remaining).toEqual([
      { user_id: "u1", id: "acc-oidc-1" },
      { user_id: "u2", id: "acc-oidc-earlier" },
    ]);
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
