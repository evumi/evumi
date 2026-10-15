import { createAuthClient } from 'better-auth/react';
import { oauthProviderClient } from '@better-auth/oauth-provider/client';
import { organizationClient, emailOTPClient } from 'better-auth/client/plugins';
import { organizationAccess, organizationRoles } from './organization-access';
export const authClient = createAuthClient({plugins: [
  emailOTPClient(),
  organizationClient({ ac: organizationAccess, roles: organizationRoles }),
  oauthProviderClient(),
]});
