import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import type { ControlDatabase } from "@evumi/db";

// Better Auth's default membership reads expose the whole roster to every role.
// Evumi guests/viewers may read analytics only, not members or invitations.
export function organizationReadGuard(db: ControlDatabase) {
  return createAuthMiddleware(async (ctx) => {
    if (!["/organization/get-full-organization", "/organization/list-members", "/organization/list-invitations"].includes(ctx.path)) return;
    const session = await getSessionFromCtx(ctx);
    if (!session) throw new APIError("UNAUTHORIZED", { message: "Please sign in" });
    const query = ctx.query as { organizationId?: string; organizationSlug?: string } | undefined;
    const id = query?.organizationSlug
      ? db.sqlite.query<{id:string},[string]>("SELECT id FROM teams WHERE slug=?").get(query.organizationSlug)?.id
      : query?.organizationId || (session.session as { activeOrganizationId?: string }).activeOrganizationId;
    const role = id && db.sqlite.query<{role:string},[string,string]>("SELECT role FROM memberships WHERE team_id=? AND user_id=?").get(id, session.user.id)?.role;
    if (role !== "owner" && role !== "admin") throw new APIError("FORBIDDEN", { message: "Administrator access required" });
  });
}
