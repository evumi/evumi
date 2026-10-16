/** Only invitation paths may survive the login/register switch. Never redirect externally. */
export function invitationReturnTo(pathname: string, search = '') {
  const isInvitation = (value: string) => /^\/invitations\/[a-zA-Z0-9_-]{1,200}$/.test(value);
  if (isInvitation(pathname)) return pathname;
  const value = new URLSearchParams(search).get('returnTo') || '';
  return isInvitation(value) ? value : undefined;
}
