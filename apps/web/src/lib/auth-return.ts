/** Pages that may survive the login/register switch. Never redirect externally. */
const SECURITY_SETTINGS = '/settings/security';
/** Invitation confirmations, and Settings → Security after a re-authentication sign-in. */
export function invitationReturnTo(pathname: string, search = '') {
  const allowed = (value: string) => /^\/invitations\/[a-zA-Z0-9_-]{1,200}$/.test(value) || value === SECURITY_SETTINGS;
  if (allowed(pathname)) return pathname;
  const value = new URLSearchParams(search).get('returnTo') || '';
  return allowed(value) ? value : undefined;
}
