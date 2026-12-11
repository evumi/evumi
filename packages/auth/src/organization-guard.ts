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

const ACTIVE_ONLY_PATHS = new Set(["/organization/get-active-member", "/organization/set-active-team"]);
const INVITATION_BODY_PATHS = new Set(["/organization/cancel-invitation"]);
const QUERY_SLUG_OR_ID_PATHS = new Set([
  "/organization/get-full-organization",
  "/organization/get-organization",
  "/organization/list-members",
  "/organization/get-active-member-role",
]);
const QUERY_ID_ONLY_PATHS = new Set(["/organization/list-invitations"]);

type OrganizationInput = { organizationId?: unknown; organizationSlug?: unknown; invitationId?: unknown; data?: unknown };
const texts = (value: unknown): string[] => {
  if (typeof value === "string") return value ? [value] : [];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string" && item.length > 0);
  return [];
};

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
    const query = (ctx.query ?? {}) as OrganizationInput;
    const body = (ctx.body ?? {}) as OrganizationInput;
    const bodyData = (body.data && typeof body.data === "object" ? body.data : {}) as OrganizationInput;
    const activeId = texts((session.session as { activeOrganizationId?: string | null }).activeOrganizationId)[0];

    const querySlugs = texts(query.organizationSlug);
    const bodySlugs = texts(body.organizationSlug);
    const queryIds = texts(query.organizationId);
    const bodyIds = texts(body.organizationId);
    const bodyDataIds = texts(bodyData.organizationId);
    const invitationIds = [...texts(body.invitationId), ...texts(query.invitationId)];

    const explicitIds = new Set<string>();
    let hasUnresolvedExplicit = false;
    const resolveSlug = (slug: string) => {
      const found = db.sqlite.query<{ id: string }, [string]>("SELECT id FROM teams WHERE slug=?").get(slug)?.id;
      if (found) explicitIds.add(found);
      else hasUnresolvedExplicit = true;
    };
    const resolveInvitation = (invitationId: string) => {
      const found = db.sqlite.query<{ id: string }, [string]>("SELECT team_id id FROM organization_invitations WHERE id=?").get(invitationId)?.id;
      if (found) explicitIds.add(found);
      else hasUnresolvedExplicit = true;
    };

    for (const slug of querySlugs) resolveSlug(slug);
    for (const slug of bodySlugs) resolveSlug(slug);
    for (const id of queryIds) explicitIds.add(id);
    for (const id of bodyIds) explicitIds.add(id);
    for (const id of bodyDataIds) explicitIds.add(id);
    for (const invitationId of invitationIds) resolveInvitation(invitationId);

    // Every candidate organization Better Auth could act on for this endpoint.
    const candidates = new Set<string>(explicitIds);
    const fallbackToActive =
      ACTIVE_ONLY_PATHS.has(ctx.path)
      || (!INVITATION_BODY_PATHS.has(ctx.path) && (
        QUERY_ID_ONLY_PATHS.has(ctx.path)
          ? queryIds.length === 0
          : QUERY_SLUG_OR_ID_PATHS.has(ctx.path)
            ? querySlugs.length === 0 && queryIds.length === 0
            : ctx.method === "GET"
              ? queryIds.length === 0
              : bodyIds.length === 0
      ));
    if (fallbackToActive && activeId) candidates.add(activeId);

    for (const id of candidates) {
      if (teamLocksMember(db, session.user.id, id))
        throw new APIError("FORBIDDEN", { code: TEAM_TWO_FACTOR_REQUIRED, message: TWO_FACTOR_REQUIRED_MESSAGE });
    }
    if (adminRead) {
      if (!candidates.size || hasUnresolvedExplicit)
        throw new APIError("FORBIDDEN", { message: "Administrator access required" });
      for (const id of candidates) {
        const role = db.sqlite.query<{ role: string }, [string, string]>("SELECT role FROM memberships WHERE team_id=? AND user_id=?").get(id, session.user.id)?.role;
        if (role !== "owner" && role !== "admin")
          throw new APIError("FORBIDDEN", { message: "Administrator access required" });
      }
    }
    if (explicitIds.size > 1 || (explicitIds.size > 0 && hasUnresolvedExplicit))
      throw new APIError("BAD_REQUEST", { message: "Conflicting organization identifiers" });
  });
}
