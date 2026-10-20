import { organization } from "better-auth/plugins";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { organizationAccess, organizationRoles, isOrganizationRole } from "./organization-access";
import type { InvitationSender } from './email';
import { uniqueSlug, validateTeamSlug, type ControlDatabase } from "@evumi/db";

function validateRole(role: string) {
  // Evumi roles are mutually exclusive. Do not accept Better Auth multi-role
  // strings and accidentally broaden the existing site authorization model.
  if (!isOrganizationRole(role))
    throw new APIError("BAD_REQUEST", { message: "请选择一个有效的团队角色" });
}
function validateLogo(logo: string | null | undefined) {
  if (!logo) return;
  try {
    const url = new URL(logo);
    if (logo.length > 2048 || url.protocol !== "https:" || url.username || url.password)
      throw new Error();
  } catch {
    throw new APIError("BAD_REQUEST", { message: "团队标志须为有效的 HTTPS 图片地址，最多 2048 个字符" });
  }
}

export function organizationPlugin({ db, appUrl, sendInvitation }: { db: ControlDatabase; appUrl: string; sendInvitation?: InvitationSender }) {
  const failures = new WeakMap<Request, APIError>();
  const mailError = () => new APIError('SERVICE_UNAVAILABLE', { message: 'Invitation email could not be sent. Please retry or copy the invitation link.' });
  const plugin = organization({
    ac: organizationAccess,
    roles: organizationRoles,
    creatorRole: "owner",
    // Deleting analytics, queues and imported data requires the data lifecycle
    // workflow; the auth endpoint must not delete only the control-plane tenant.
    disableOrganizationDeletion: true,
    invitationExpiresIn: 48 * 3600,
    sendInvitationEmail: sendInvitation ? async (data, request) => {
      const url = new URL(`/invitations/${encodeURIComponent(data.id)}`, appUrl).href;
      try {
        await sendInvitation({ email: data.email, team: data.organization.name,
          inviter: data.inviter.user.name, role: data.role, url, expiresAt: data.invitation.expiresAt });
      } catch (error) {
        // Better Auth swallows callback errors. Surface delivery failure on the
        // originating HTTP request without logging recipients or invite URLs.
        const failure = error instanceof APIError && error.body?.code === 'EMAIL_DAILY_LIMIT' ? error : mailError();
        if (request) failures.set(request, failure);
        else throw failure;
      }
    } : undefined,
    organizationHooks: {
      beforeCreateOrganization: async ({ organization }) => {
        validateLogo(organization.logo);
        const name = organization.name?.trim();
        if (!name || name.length > 100)
          throw new APIError("BAD_REQUEST", { message: "团队名称须为 1–100 个字符" });
        // All default organizations use the same short URL allocation as manual creation.
        const slug = !organization.slug || organization.slug.startsWith("team-")
          ? uniqueSlug(db.sqlite, "team") : checkSlug(organization.slug);
        return { data: { ...organization, name, slug } };
      },
      beforeUpdateOrganization: async ({ organization, member }) => {
        validateLogo(organization.logo);
        const data = { ...organization };
        if (organization.slug !== undefined) data.slug = checkSlug(organization.slug, member.organizationId);
        if (organization.name !== undefined) {
          const name = organization.name.trim();
          if (!name || name.length > 100)
            throw new APIError("BAD_REQUEST", { message: "团队名称须为 1–100 个字符" });
          data.name = name;
        }
        return { data };
      },
      beforeAddMember: async ({ member }) => { validateRole(member.role); },
      beforeUpdateMemberRole: async ({ newRole }) => { validateRole(newRole); },
      beforeCreateInvitation: async ({ invitation }) => { validateRole(invitation.role); },
      beforeAcceptInvitation: async ({ invitation }) => { validateRole(invitation.role); },
    },
  });
  function checkSlug(value: string, teamId?: string) {
    try { return validateTeamSlug(db.sqlite, value, teamId); }
    catch (error) { throw new APIError("BAD_REQUEST", { message: (error as Error).message }); }
  }
  return { ...plugin, hooks: { after: [{
    matcher: (ctx: { path?: string }) => ctx.path === '/organization/invite-member',
    handler: createAuthMiddleware(async ctx => {
      if (ctx.request && failures.has(ctx.request)) {
        const error = failures.get(ctx.request)!;
        failures.delete(ctx.request);
        throw error;
      }
    }),
  }] } };
}
