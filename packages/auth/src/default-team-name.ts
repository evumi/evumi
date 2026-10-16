/** Distinguish auto-created teams without exposing the owner's full email. */
export function defaultTeamName(user: { id: string; name?: string; email: string }) {
  const display = user.name?.trim() || user.email.split('@')[0]?.trim() || `User ${user.id.slice(0, 8)}`;
  const label = display.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 88) || `User ${user.id.slice(0, 8)}`;
  return `${label}'s Team`;
}
