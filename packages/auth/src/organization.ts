import { organization } from "better-auth/plugins";
import { APIError } from "better-auth/api";
import { organizationAccess, organizationRoles, isOrganizationRole } from "./organization-access";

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

export function organizationPlugin() {
  return organization({
    ac: organizationAccess,
    roles: organizationRoles,
    creatorRole: "owner",
    // Deleting analytics, queues and imported data requires the data lifecycle
    // workflow; the auth endpoint must not delete only the control-plane tenant.
    disableOrganizationDeletion: true,
    organizationHooks: {
      beforeCreateOrganization: async ({ organization }) => {
        validateLogo(organization.logo);
        const name = organization.name?.trim();
        if (!name || name.length > 100)
          throw new APIError("BAD_REQUEST", { message: "团队名称须为 1–100 个字符" });
        return { data: { ...organization, name } };
      },
      beforeUpdateOrganization: async ({ organization }) => {
        validateLogo(organization.logo);
        if (organization.name !== undefined) {
          const name = organization.name.trim();
          if (!name || name.length > 100)
            throw new APIError("BAD_REQUEST", { message: "团队名称须为 1–100 个字符" });
          return { data: { ...organization, name } };
        }
      },
      beforeAddMember: async ({ member }) => { validateRole(member.role); },
      beforeUpdateMemberRole: async ({ newRole }) => { validateRole(newRole); },
      beforeCreateInvitation: async ({ invitation }) => { validateRole(invitation.role); },
      beforeAcceptInvitation: async ({ invitation }) => { validateRole(invitation.role); },
    },
  });
}
