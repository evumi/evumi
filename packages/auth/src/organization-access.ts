import { createAccessControl } from "better-auth/plugins/access";
import { defaultStatements, ownerAc, adminAc } from "better-auth/plugins/organization/access";

export const organizationAccess = createAccessControl(defaultStatements);
// Analytics/site permissions are checked against these same member rows by the
// server. Read-only roles cannot mutate organization membership or invitations.
export const organizationRoles = {
  owner: organizationAccess.newRole(ownerAc.statements),
  admin: organizationAccess.newRole(adminAc.statements),
  editor: organizationAccess.newRole({}),
  viewer: organizationAccess.newRole({}),
  guest: organizationAccess.newRole({}),
};

export function isOrganizationRole(role: string): role is keyof typeof organizationRoles {
  return Object.hasOwn(organizationRoles, role);
}
