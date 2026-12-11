import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ControlDatabase, asMachine, authenticateApiKey, createApiKey, listApiKeys,
  invitationTwoFactor, setTeamTwoFactorRequirement, teamLocksMember, teamSecurity, teamTwoFactorMigration, teamTwoFactorVersion, teamsRequiringTwoFactor, TWO_FACTOR_REQUIRED,
} from "./index";

const REQUIRED = "This team requires two-factor authentication";

/** A team with an enrolled owner and three members who have not enabled two-factor authentication. */
function fixture() {
  const db = new ControlDatabase(":memory:");
  for (const id of ["owner", "admin", "viewer", "guest", "outsider"])
    db.sqlite.query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES (?,?,?,1,NULL,0,0)").run(id, id, `${id}@example.test`);
  const team = db.createTeam("owner", "Team");
  for (const [id, role] of [["admin", "admin"], ["viewer", "viewer"], ["guest", "guest"]] as const)
    db.sqlite.query("INSERT INTO memberships(team_id,user_id,role,created_at) VALUES (?,?,?,0)").run(team.id, id, role);
  const site = db.createSite("owner", team.id, "private.test", "UTC"), shared = db.createSite("owner", team.id, "public.test", "UTC");
  db.sqlite.query("INSERT INTO site_grants VALUES (?,?,'viewer')").run(site.id, "guest");
  db.setSiteVisibility("owner", shared.id, true);
  const enroll = (id: string, enabled = true) => db.sqlite.query("UPDATE user SET two_factor_enabled=? WHERE id=?").run(enabled ? 1 : 0, id);
  return { db, team, site, shared, enroll };
}
function refusal(work: () => unknown) {
  try { work(); } catch (error) { return error as { status?: number; code?: string; message: string }; }
  throw new Error("Expected a refusal");
}

test("the team two-factor migration is idempotent and existing teams keep an open policy", () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-team-2fa-")), path = join(dir, "control.sqlite");
  try {
    let db = new ControlDatabase(path);
    db.sqlite.query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES ('owner','Owner','owner@example.test',1,NULL,0,0)").run();
    const team = db.createTeam("owner", "Team");
    // Later migrations follow this one, so the ledger row is addressed by its own version.
    const version = teamTwoFactorVersion;
    // The previous release: no column and no ledger entry.
    db.sqlite.exec(`ALTER TABLE teams DROP COLUMN require_two_factor; DELETE FROM schema_migrations WHERE version=${version};`);
    db.close();
    for (let attempt = 0; attempt < 2; attempt++) {
      db = new ControlDatabase(path);
      expect(db.sqlite.query("SELECT id,require_two_factor FROM teams").get()).toEqual({ id: team.id, require_two_factor: 0 });
      expect(db.teams("owner")[0]).toMatchObject({ id: team.id, role: "owner", twoFactorRequired: false, locked: false });
      // A partially applied upgrade (column present, ledger row missing) replays cleanly.
      db.sqlite.exec(`DELETE FROM schema_migrations WHERE version=${version};`);
      teamTwoFactorMigration(db.sqlite);
      db.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("only an owner who has enrolled can require two-factor authentication", () => {
  const { db, team, enroll } = fixture();
  try {
    const open = teamSecurity(db, "owner", team.id);
    expect({ ...open, membersWithoutTwoFactor: [...open.membersWithoutTwoFactor].sort() }).toEqual({
      requireTwoFactor: false, membersWithoutTwoFactor: ["admin", "guest", "owner", "viewer"], membersWithoutTwoFactorCount: 4,
      memberCount: 4, viewerTwoFactorEnabled: false, canManage: true,
    });
    expect(teamSecurity(db, "admin", team.id)).toMatchObject({ canManage: false, requireTwoFactor: false });
    expect(refusal(() => teamSecurity(db, "viewer", team.id)).status).toBe(403);
    expect(refusal(() => teamSecurity(db, "outsider", team.id)).status).toBe(404);
    expect(refusal(() => setTeamTwoFactorRequirement(db, "owner", team.id, "yes")).status).toBe(400);
    // The owner must be enrolled first, so the change cannot lock out the person making it.
    expect(refusal(() => setTeamTwoFactorRequirement(db, "owner", team.id, true))).toMatchObject({ status: 409 });
    expect(db.teams("owner")[0]!.twoFactorRequired).toBe(false);
    enroll("owner"); enroll("admin");
    expect(refusal(() => setTeamTwoFactorRequirement(db, "admin", team.id, true)).status).toBe(403);
    expect(setTeamTwoFactorRequirement(db, "owner", team.id, true)).toMatchObject({
      requireTwoFactor: true, membersWithoutTwoFactor: ["guest", "viewer"], membersWithoutTwoFactorCount: 2, viewerTwoFactorEnabled: true,
    });
    expect(teamsRequiringTwoFactor(db, "viewer")).toEqual([{ id: team.id, name: "Team" }]);
    expect(teamsRequiringTwoFactor(db, "outsider")).toEqual([]);
    // An administrator cannot lift the requirement either.
    expect(refusal(() => setTeamTwoFactorRequirement(db, "admin", team.id, false)).status).toBe(403);
    expect(setTeamTwoFactorRequirement(db, "owner", team.id, false).requireTwoFactor).toBe(false);
    expect(db.teamRole("viewer", team.id)).toBe("viewer");
  } finally { db.close(); }
});

test("a requiring team refuses members who have not enrolled, and only them", () => {
  const { db, team, site, enroll } = fixture();
  try {
    enroll("owner"); enroll("admin");
    setTeamTwoFactorRequirement(db, "owner", team.id, true);
    expect(db.teamRole("owner", team.id)).toBe("owner");
    expect(db.teamRole("admin", team.id)).toBe("admin");
    expect(refusal(() => db.teamRole("viewer", team.id))).toMatchObject({ status: 403, code: TWO_FACTOR_REQUIRED });
    expect(refusal(() => db.teamRole("viewer", team.id)).message).toContain(REQUIRED);
    expect(refusal(() => db.site("guest", site.id)).code).toBe(TWO_FACTOR_REQUIRED);
    expect(refusal(() => db.sites("viewer", team.id)).code).toBe(TWO_FACTOR_REQUIRED);
    expect(refusal(() => db.teamRole("outsider", team.id)).status).toBe(404);
    // Membership is still readable: the target of an action, and the team URL a member opens.
    expect(db.membershipRole("viewer", team.id)).toBe("viewer");
    expect(teamLocksMember(db, "viewer", team.id)).toBe(true);
    expect(teamLocksMember(db, "owner", team.id)).toBe(false);
    expect(teamLocksMember(db, "outsider", team.id)).toBe(false);
    expect(db.teamBySlug("viewer", db.teams("viewer")[0]!.slug).id).toBe(team.id);
    expect(db.teams("viewer")).toMatchObject([{ id: team.id, role: "viewer", twoFactorRequired: true, locked: true }]);
    expect(db.accessibleTeams("viewer")).toEqual([]);
    expect(db.teams("owner")).toMatchObject([{ twoFactorRequired: true, locked: false }]);
    expect(db.accessibleTeams("owner")).toHaveLength(1);
    // An owner can still change or remove a member who has not enrolled.
    db.updateRole("owner", team.id, "viewer", "editor");
    expect(db.membershipRole("viewer", team.id)).toBe("editor");
    // Enrolling restores access at once; removing the factor takes it away again.
    enroll("viewer");
    expect(db.teamRole("viewer", team.id)).toBe("editor");
    expect(db.sites("viewer", team.id)).toHaveLength(2);
    enroll("viewer", false);
    expect(refusal(() => db.site("viewer", site.id)).code).toBe(TWO_FACTOR_REQUIRED);
  } finally { db.close(); }
});

test("a refused member reads a public site as a visitor and is told why a private one is closed", () => {
  const { db, team, site, shared, enroll } = fixture();
  try {
    enroll("owner");
    expect(db.reportSite("viewer", site.id)).toMatchObject({ publicAccess: false, canEdit: false });
    setTeamTwoFactorRequirement(db, "owner", team.id, true);
    expect(refusal(() => db.reportSite("viewer", site.id))).toMatchObject({ status: 403, code: TWO_FACTOR_REQUIRED });
    expect(db.reportSite("viewer", shared.id)).toMatchObject({ publicAccess: true, canEdit: false, canManage: false });
    expect(db.reportSite("owner", shared.id)).toMatchObject({ publicAccess: false, canManage: true });
    // Someone outside the team is unaffected by its policy.
    expect(refusal(() => db.reportSite("outsider", site.id)).status).toBe(404);
    expect(db.reportSite("outsider", shared.id).publicAccess).toBe(true);
    expect(db.reportSite(null, shared.id).publicAccess).toBe(true);
  } finally { db.close(); }
});

test("API keys and schedules keep working for an issuer who has not enrolled; the console does not", async () => {
  const { db, team, site, enroll } = fixture();
  try {
    const key = createApiKey(db, "admin", team.id, { name: "deploy", kind: "sites" }, 1000);
    enroll("owner");
    setTeamTwoFactorRequirement(db, "owner", team.id, true);
    // The issuer no longer reaches the console, where keys are created and listed.
    expect(refusal(() => createApiKey(db, "admin", team.id, { name: "another" })).code).toBe(TWO_FACTOR_REQUIRED);
    expect(refusal(() => listApiKeys(db, "admin", team.id)).code).toBe(TWO_FACTOR_REQUIRED);
    // The key itself is a machine credential and still authenticates.
    expect(authenticateApiKey(db, "Bearer " + key.token, 1001)).toMatchObject({ userId: "admin", teamId: team.id, kind: "sites" });
    expect(refusal(() => db.site("admin", site.id)).code).toBe(TWO_FACTOR_REQUIRED);
    expect(asMachine(() => db.site("admin", site.id)).id).toBe(site.id);
    expect(asMachine(() => db.accessibleTeams("admin"))).toHaveLength(1);
    // The exemption follows awaited work and ends with it.
    const inside = await asMachine(async () => { await Promise.resolve(); return db.teamRole("admin", team.id); });
    expect(inside).toBe("admin");
    expect(refusal(() => db.teamRole("admin", team.id)).code).toBe(TWO_FACTOR_REQUIRED);
    // Role checks still apply to a machine principal: losing the role ends the key.
    db.updateRole("owner", team.id, "admin", "viewer");
    expect(() => authenticateApiKey(db, "Bearer " + key.token, 1002)).toThrow("Invalid API key");
    expect(refusal(() => asMachine(() => db.requireTeamAdmin("admin", team.id))).status).toBe(403);
  } finally { db.close(); }
});

test("an invitation says whether its team requires two-factor authentication", () => {
  const { db, team, enroll } = fixture();
  try {
    db.sqlite.query("INSERT INTO organization_invitations(id,team_id,email,role,status,inviter_id,expires_at,created_at) VALUES ('inv',?,'new@example.test','viewer','pending','owner',9999999999999,0)").run(team.id);
    db.sqlite.query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES ('invitee','New','New@Example.test',1,NULL,0,0)").run();
    expect(invitationTwoFactor(db, "invitee", "inv")).toEqual({ requireTwoFactor: false, twoFactorEnabled: false });
    enroll("owner");
    setTeamTwoFactorRequirement(db, "owner", team.id, true);
    expect(invitationTwoFactor(db, "invitee", "inv")).toEqual({ requireTwoFactor: true, twoFactorEnabled: false });
    enroll("invitee");
    expect(invitationTwoFactor(db, "invitee", "inv")).toEqual({ requireTwoFactor: true, twoFactorEnabled: true });
    // Only the recipient may ask about an invitation.
    expect(refusal(() => invitationTwoFactor(db, "outsider", "inv")).status).toBe(404);
    expect(refusal(() => invitationTwoFactor(db, "invitee", "missing")).status).toBe(404);
    // Expired or non-pending invitations are not disclosed.
    db.sqlite.query("INSERT INTO organization_invitations(id,team_id,email,role,status,inviter_id,expires_at,created_at) VALUES ('inv-exp',?,'new@example.test','viewer','pending','owner',1,0)").run(team.id);
    db.sqlite.query("INSERT INTO organization_invitations(id,team_id,email,role,status,inviter_id,expires_at,created_at) VALUES ('inv-done',?,'new@example.test','viewer','accepted','owner',9999999999999,0)").run(team.id);
    db.sqlite.query("INSERT INTO organization_invitations(id,team_id,email,role,status,inviter_id,expires_at,created_at) VALUES ('inv-cancel',?,'new@example.test','viewer','canceled','owner',9999999999999,0)").run(team.id);
    expect(refusal(() => invitationTwoFactor(db, "invitee", "inv-exp")).status).toBe(404);
    expect(refusal(() => invitationTwoFactor(db, "invitee", "inv-done")).status).toBe(404);
    expect(refusal(() => invitationTwoFactor(db, "invitee", "inv-cancel")).status).toBe(404);
  } finally { db.close(); }
});
