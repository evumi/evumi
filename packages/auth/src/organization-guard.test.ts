import { expect, test } from "bun:test";
import { ControlDatabase, setTeamTwoFactorRequirement } from "@evumi/db";
import { createAuth, TEAM_TWO_FACTOR_REQUIRED } from "./server";

function fixture() {
  const db = new ControlDatabase(":memory:"), origin = "http://localhost:8787";
  const auth = createAuth(db, { appUrl: origin, authSecret: crypto.randomUUID() + crypto.randomUUID(), allowSignup: true, sendOtp: null, sendInvitation: null });
  const request = (path: string, body?: unknown, cookie = "") => auth.handler(new Request(origin + "/api/auth" + path, {
    method: body ? "POST" : "GET",
    headers: { origin, "content-type": "application/json", cookie, "x-evumi-client-ip": `198.18.${Math.random() * 256 | 0}.${Math.random() * 256 | 0}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }));
  const signup = async (email: string) => {
    const response = await request("/sign-up/email", { name: email, password: "test-password-before", email });
    expect(response.status).toBe(200);
    return { user: (await response.json()).user as { id: string; email: string }, cookie: response.headers.getSetCookie().map(x => x.split(";")[0]).join("; ") };
  };
  const enroll = (id: string, enabled = true) => db.sqlite.query("UPDATE user SET two_factor_enabled=? WHERE id=?").run(enabled ? 1 : 0, id);
  return { db, request, signup, enroll };
}

test("organization endpoints refuse a member the team's two-factor requirement has not cleared, and only for that team", async () => {
  const f = fixture();
  try {
    const owner = await f.signup("owner@example.test"), admin = await f.signup("admin@example.test"), invitee = await f.signup("invitee@example.test");
    const team = f.db.teams(owner.user.id)[0]!, own = f.db.teams(admin.user.id)[0]!;
    f.db.sqlite.query("INSERT INTO memberships(team_id,user_id,role,created_at) VALUES (?,?,'admin',0)").run(team.id, admin.user.id);
    const invite = await (await f.request("/organization/invite-member", { organizationId: team.id, email: invitee.user.email, role: "viewer" }, owner.cookie)).json();
    const pending = await (await f.request("/organization/invite-member", { organizationId: team.id, email: "later@example.test", role: "viewer" }, owner.cookie)).json();
    // Without a requirement an administrator reads and manages the team.
    expect((await f.request(`/organization/list-members?organizationId=${team.id}`, undefined, admin.cookie)).status).toBe(200);
    f.enroll(owner.user.id);
    setTeamTwoFactorRequirement(f.db, owner.user.id, team.id, true);

    const refused = async (response: Response) => {
      expect(response.status).toBe(403);
      expect((await response.json()).code).toBe(TEAM_TWO_FACTOR_REQUIRED);
    };
    // The team is named by id, by slug, by an invitation, or is the session's active one.
    for (const route of ["get-full-organization", "list-members", "list-invitations"]) {
      await refused(await f.request(`/organization/${route}?organizationId=${team.id}`, undefined, admin.cookie));
    }
    await refused(await f.request(`/organization/get-full-organization?organizationSlug=${team.slug}`, undefined, admin.cookie));
    await refused(await f.request("/organization/invite-member", { organizationId: team.id, email: "x@example.test", role: "viewer" }, admin.cookie));
    await refused(await f.request("/organization/update", { organizationId: team.id, data: { name: "Renamed" } }, admin.cookie));
    await refused(await f.request("/organization/cancel-invitation", { invitationId: pending.id }, admin.cookie));
    const ownerMember = f.db.sqlite.query<{ id: string }, [string, string]>("SELECT id FROM memberships WHERE team_id=? AND user_id=?").get(team.id, owner.user.id)!;
    await refused(await f.request("/organization/remove-member", { organizationId: team.id, memberIdOrEmail: ownerMember.id }, admin.cookie));
    expect((await f.request("/organization/set-active", { organizationId: team.id }, admin.cookie)).status).toBe(200);
    await refused(await f.request("/organization/get-full-organization", undefined, admin.cookie));
    await refused(await f.request("/organization/list-members", undefined, admin.cookie));
    expect(f.db.sqlite.query("SELECT name FROM teams WHERE id=?").get(team.id)).toEqual({ name: team.name });
    expect(f.db.sqlite.query("SELECT status FROM organization_invitations WHERE id=?").get(pending.id)).toEqual({ status: "pending" });

    // Their other team, their list of teams and their own invitations stay available.
    expect((await f.request(`/organization/list-members?organizationId=${own.id}`, undefined, admin.cookie)).status).toBe(200);
    const listed = await f.request("/organization/list", undefined, admin.cookie);
    expect(listed.status).toBe(200);
    expect((await listed.json()).map((o: { id: string }) => o.id).sort()).toEqual([team.id, own.id].sort());
    // The owner has enrolled and is not affected.
    expect((await f.request(`/organization/list-members?organizationId=${team.id}`, undefined, owner.cookie)).status).toBe(200);

    // An invitee may read and accept the invitation; the team then waits for them to enroll.
    expect((await f.request(`/organization/get-invitation?id=${invite.id}`, undefined, invitee.cookie)).status).toBe(200);
    expect((await f.request("/organization/accept-invitation", { invitationId: invite.id }, invitee.cookie)).status).toBe(200);
    expect(f.db.membershipRole(invitee.user.id, team.id)).toBe("viewer");
    expect(() => f.db.teamRole(invitee.user.id, team.id)).toThrow("requires two-factor authentication");

    // Enrolling clears the refusal; a refused member can always leave.
    f.enroll(admin.user.id);
    expect((await f.request(`/organization/list-members?organizationId=${team.id}`, undefined, admin.cookie)).status).toBe(200);
    f.enroll(admin.user.id, false);
    expect((await f.request("/organization/leave", { organizationId: team.id }, admin.cookie)).status).toBe(200);
    expect(() => f.db.membershipRole(admin.user.id, team.id)).toThrow("Team not found");
    // Lifting the requirement reopens the team to members who never enrolled.
    setTeamTwoFactorRequirement(f.db, owner.user.id, team.id, false);
    expect(f.db.teamRole(invitee.user.id, team.id)).toBe("viewer");
  } finally { f.db.close(); }
});

test("an organization update cannot change the two-factor requirement", async () => {
  const f = fixture();
  try {
    const owner = await f.signup("owner@example.test");
    const team = f.db.teams(owner.user.id)[0]!;
    const update = await f.request("/organization/update", { organizationId: team.id, data: { name: "Renamed", requireTwoFactor: true, require_two_factor: 1, metadata: { requireTwoFactor: true } } }, owner.cookie);
    // Better Auth may accept or reject the unknown fields; either way the policy is untouched.
    expect([200, 400]).toContain(update.status);
    expect(f.db.sqlite.query("SELECT require_two_factor FROM teams WHERE id=?").get(team.id)).toEqual({ require_two_factor: 0 });
    expect(f.db.teams(owner.user.id)[0]).toMatchObject({ twoFactorRequired: false, locked: false });
  } finally { f.db.close(); }
});

test("organizationGuard rejects parameter smuggling across query, body, invitationId and activeOrganizationId", async () => {
  const f = fixture();
  try {
    const owner = await f.signup("owner-smuggle@example.test");
    const lockedAdmin = await f.signup("locked-admin@example.test");
    const viewer = await f.signup("viewer-smuggle@example.test");
    const guest = await f.signup("guest-smuggle@example.test");
    const team = f.db.teams(owner.user.id)[0]!;
    const adminOwn = f.db.teams(lockedAdmin.user.id)[0]!;
    const viewerOwn = f.db.teams(viewer.user.id)[0]!;
    const guestOwn = f.db.teams(guest.user.id)[0]!;
    f.db.sqlite.query("INSERT INTO memberships(team_id,user_id,role,created_at) VALUES (?,?,'admin',0)").run(team.id, lockedAdmin.user.id);
    f.db.sqlite.query("INSERT INTO memberships(team_id,user_id,role,created_at) VALUES (?,?,'viewer',0)").run(team.id, viewer.user.id);
    f.db.sqlite.query("INSERT INTO memberships(team_id,user_id,role,created_at) VALUES (?,?,'guest',0)").run(team.id, guest.user.id);
    const pending = await (await f.request("/organization/invite-member", { organizationId: team.id, email: "pending@example.test", role: "viewer" }, owner.cookie)).json();

    // Viewer and guest cannot smuggle their own organizationSlug to read victim team's invitations.
    for (const [cookie, ownSlug] of [[viewer.cookie, viewerOwn.slug], [guest.cookie, guestOwn.slug]] as const) {
      const res = await f.request(`/organization/list-invitations?organizationId=${team.id}&organizationSlug=${ownSlug}`, undefined, cookie);
      expect(res.status).toBe(403);
      // Even with activeOrganizationId set to victim team and only ownSlug in query, list-invitations refuses.
      expect((await f.request("/organization/set-active", { organizationId: team.id }, cookie)).status).toBe(200);
      const activeFallback = await f.request(`/organization/list-invitations?organizationSlug=${ownSlug}`, undefined, cookie);
      expect(activeFallback.status).toBe(403);
    }

    // Require 2FA on victim team so lockedAdmin is 2FA-locked.
    f.enroll(owner.user.id);
    setTeamTwoFactorRequirement(f.db, owner.user.id, team.id, true);
    expect((await f.request("/organization/set-active", { organizationId: team.id }, lockedAdmin.cookie)).status).toBe(200);

    const refused2fa = async (response: Response) => {
      expect(response.status).toBe(403);
      expect((await response.json()).code).toBe(TEAM_TWO_FACTOR_REQUIRED);
    };

    // Smuggling ?organizationSlug=nonexistent on mutating endpoints with body.organizationId, body.invitationId, or activeOrganizationId.
    await refused2fa(await f.request("/organization/invite-member?organizationSlug=nonexistent", { organizationId: team.id, email: "smuggled@example.test", role: "viewer" }, lockedAdmin.cookie));
    await refused2fa(await f.request("/organization/invite-member?organizationSlug=nonexistent", { email: "smuggled2@example.test", role: "viewer" }, lockedAdmin.cookie));
    await refused2fa(await f.request("/organization/update?organizationSlug=nonexistent", { organizationId: team.id, data: { name: "Hacked" } }, lockedAdmin.cookie));
    await refused2fa(await f.request("/organization/update?organizationSlug=nonexistent", { data: { name: "Hacked2" } }, lockedAdmin.cookie));
    await refused2fa(await f.request("/organization/cancel-invitation?organizationSlug=nonexistent", { invitationId: pending.id }, lockedAdmin.cookie));
    await refused2fa(await f.request(`/organization/cancel-invitation?organizationSlug=${adminOwn.slug}`, { invitationId: pending.id }, lockedAdmin.cookie));

    // Smuggling body.data.organizationId pointing at an unlocked team without top-level organizationId
    // must NOT suppress activeOrganizationId fallback on mutating org endpoints.
    const viewerMember = f.db.sqlite.query<{ id: string }, [string, string]>("SELECT id FROM memberships WHERE team_id=? AND user_id=?").get(team.id, viewer.user.id)!;
    await refused2fa(await f.request("/organization/invite-member", { email: "smuggled-data@example.test", role: "viewer", data: { organizationId: adminOwn.id } }, lockedAdmin.cookie));
    await refused2fa(await f.request("/organization/update", { data: { name: "HackedViaDataOrg", organizationId: adminOwn.id } }, lockedAdmin.cookie));
    await refused2fa(await f.request("/organization/remove-member", { memberIdOrEmail: viewerMember.id, data: { organizationId: adminOwn.id } }, lockedAdmin.cookie));
    await refused2fa(await f.request("/organization/update-member-role", { memberId: viewerMember.id, role: "editor", data: { organizationId: adminOwn.id } }, lockedAdmin.cookie));

    // Active-member endpoint ignores query params and reads activeOrganizationId.
    await refused2fa(await f.request("/organization/get-active-member?organizationSlug=nonexistent", undefined, lockedAdmin.cookie));
    await refused2fa(await f.request(`/organization/get-active-member?organizationId=${adminOwn.id}`, undefined, lockedAdmin.cookie));
    // list-invitations with victim organizationId + attacker organizationSlug for 2FA-locked admin.
    await refused2fa(await f.request(`/organization/list-invitations?organizationId=${team.id}&organizationSlug=${adminOwn.slug}`, undefined, lockedAdmin.cookie));
    await refused2fa(await f.request(`/organization/list-invitations?organizationSlug=${adminOwn.slug}`, undefined, lockedAdmin.cookie));

    // Confirm nothing mutated.
    expect(f.db.sqlite.query("SELECT name FROM teams WHERE id=?").get(team.id)).toEqual({ name: team.name });
    expect(f.db.sqlite.query("SELECT status FROM organization_invitations WHERE id=?").get(pending.id)).toEqual({ status: "pending" });
    expect(f.db.sqlite.query("SELECT role FROM memberships WHERE id=?").get(viewerMember.id)).toEqual({ role: "viewer" });
    expect(f.db.sqlite.query("SELECT 1 FROM organization_invitations WHERE team_id=? AND email='smuggled-data@example.test'").get(team.id)).toBeNull();
    // Legitimate access to lockedAdmin's own team still works even while activeOrganizationId is the locked team.
    expect((await f.request(`/organization/list-invitations?organizationId=${adminOwn.id}`, undefined, lockedAdmin.cookie)).status).toBe(200);
    expect((await f.request("/organization/update", { organizationId: adminOwn.id, data: { name: "Renamed Own" } }, lockedAdmin.cookie)).status).toBe(200);
  } finally { f.db.close(); }
});
