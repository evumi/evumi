import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { teamLocksMember, TWO_FACTOR_REQUIRED_MESSAGE, type ControlDatabase } from "@evumi/db";

/** Code of the refusal a member gets from a team that requires two-factor authentication. */
export const TEAM_TWO_FACTOR_REQUIRED = "TEAM_TWO_FACTOR_REQUIRED";

// Better Auth's default membership reads expose the whole roster to every role.
// Evumi guests/viewers may read analytics only, not members or invitations.
const ADMIN_READS = new Set(["/organization/get-full-organization", "/organization/list-members", "/organization/list-invitations"]);
/**
 * Organization endpoints a member may still use while a team's two-factor requirement refuses
 * them: finding their teams, choosing one, leaving, and answering invitations. Every other
 * organization endpoint reads or manages one team and is refused for that team.
 */
const OPEN_TO_LOCKED = new Set([
  "/organization/list", "/organization/create", "/organization/check-slug", "/organization/set-active", "/organization/leave",
  "/organization/accept-invitation", "/organization/reject-invitation", "/organization/get-invitation", "/organization/list-user-invitations",
]);

type OrganizationInput = { organizationId?: unknown; organizationSlug?: unknown; invitationId?: unknown };
const text = (value: unknown) => typeof value === "string" && value ? value : undefined;

/**
 * Guards Better Auth's organization endpoints, which do not pass through ControlDatabase.teamRole:
 * - roster and invitation reads are for owners and administrators;
 * - a member who has not met the team's two-factor requirement cannot read or manage that team.
 */
export function organizationGuard(db: ControlDatabase) {
  return createAuthMiddleware(async (ctx) => {
    if (!ctx.path?.startsWith("/organization/")) return;
    const adminRead = ADMIN_READS.has(ctx.path);
    if (!adminRead && OPEN_TO_LOCKED.has(ctx.path)) return;
    const session = await getSessionFromCtx(ctx);
    if (!session) {
      if (adminRead) throw new APIError("UNAUTHORIZED", { message: "Please sign in" });
      return;
    }
    const query = (ctx.query ?? {}) as OrganizationInput, body = (ctx.body ?? {}) as OrganizationInput;
    const slug = text(query.organizationSlug) ?? text(body.organizationSlug);
    const invitationId = text(body.invitationId);
    const id = slug
      ? db.sqlite.query<{id:string},[string]>("SELECT id FROM teams WHERE slug=?").get(slug)?.id
      : text(query.organizationId) ?? text(body.organizationId)
        ?? (invitationId ? db.sqlite.query<{id:string},[string]>("SELECT team_id id FROM organization_invitations WHERE id=?").get(invitationId)?.id : undefined)
        ?? text((session.session as { activeOrganizationId?: string | null }).activeOrganizationId);
    if (id && teamLocksMember(db, session.user.id, id))
      throw new APIError("FORBIDDEN", { code: TEAM_TWO_FACTOR_REQUIRED, message: TWO_FACTOR_REQUIRED_MESSAGE });
    if (!adminRead) return;
    const role = id && db.sqlite.query<{role:string},[string,string]>("SELECT role FROM memberships WHERE team_id=? AND user_id=?").get(id, session.user.id)?.role;
    if (role !== "owner" && role !== "admin") throw new APIError("FORBIDDEN", { message: "Administrator access required" });
  });
}
