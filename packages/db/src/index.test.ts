import { expect, test } from "bun:test";
import { ControlDatabase } from "./index";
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
test("replica sequence reservations share the ingress counter with nextSequence", () => {
  const db = new ControlDatabase(":memory:");
  try {
    expect(db.nextSequence()).toBe("1");
    expect(db.reserveSequence(1000)).toBe(1001);
    expect(db.nextSequence()).toBe("1002");
    expect(db.reserveSequence(1)).toBe(1003);
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(() => db.reserveSequence(bad)).toThrow();
    expect(db.nextSequence()).toBe("1004");
  } finally { db.close(); }
});
