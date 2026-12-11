import { siteMembers } from "@evumi/db";
import { HttpError, object, string } from "@evumi/shared";
import type { ServerServices } from "./index";

// Organizations/members belong to Better Auth; individual site grants remain
// Evumi data. Both paths read the same member rows, so revocation is immediate.
export class SiteMemberService {
  constructor(private services: Pick<ServerServices, "db" | "auth">) {}

  async save(actor: string, siteId: string, raw: unknown) {
    const { db, auth } = this.services;
    const site = db.site(actor, siteId);
    db.requireTeamAdmin(actor, site.teamId);
    const input = object(raw), email = string(input.email, "email", 320).toLowerCase();
    if (input.role !== "editor" && input.role !== "viewer") throw new HttpError(400, "Invalid site role");
    const target = db.sqlite.query<{ id: string }, [string]>("SELECT id FROM user WHERE lower(email)=?").get(email);
    if (!target) throw new HttpError(404, "该邮箱尚未注册，请先在本实例创建账户");
    const member = db.sqlite.query<{ role: string }, [string, string]>("SELECT role FROM memberships WHERE team_id=? AND user_id=?").get(site.teamId, target.id);
    if (!member) await auth.api.addMember({ body: { organizationId: site.teamId, userId: target.id, role: "guest" } });
    db.sqlite.transaction(() => {
      db.requireTeamAdmin(actor, site.teamId);
      // The invited person is the target, not the actor: their role is read whatever the team's sign-in policy.
      if (db.membershipRole(target.id, site.teamId) !== "guest") throw new HttpError(409, "该用户已有团队权限，请在团队设置中管理");
      db.sqlite.query("INSERT INTO site_grants VALUES (?,?,?) ON CONFLICT(site_id,user_id) DO UPDATE SET role=excluded.role").run(siteId, target.id, input.role as string);
    })();
    return siteMembers(db, actor, siteId);
  }

  async remove(actor: string, siteId: string, targetId: string, headers: Headers) {
    const { db, auth } = this.services;
    const site = db.site(actor, siteId);
    db.requireTeamAdmin(actor, site.teamId);
    db.sqlite.query("DELETE FROM site_grants WHERE site_id=? AND user_id=?").run(siteId, targetId);
    const membership = db.sqlite.query<{ id: string }, [string, string, string, string]>(
      "SELECT id FROM memberships WHERE team_id=? AND user_id=? AND role='guest' AND NOT EXISTS(SELECT 1 FROM site_grants g JOIN sites s ON s.id=g.site_id WHERE g.user_id=? AND s.team_id=?)",
    ).get(site.teamId, targetId, targetId, site.teamId);
    if (membership) await auth.api.removeMember({ headers, body: { organizationId: site.teamId, memberIdOrEmail: membership.id } });
    return { removed: true };
  }
}
