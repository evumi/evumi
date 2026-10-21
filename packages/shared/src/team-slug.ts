// Keep browser feedback and API validation in sync. These names belong to
// platform routes or imply platform privileges; they cannot identify a team.
const reservedTeamSlugs = new Set([
  "admin", "administrator", "super", "superadmin", "root", "system",
  "staff", "support", "owner", "internal", "public", "private",
  "api", "auth", "oauth", "mcp", "sdk", "sites", "teams", "share",
  "settings", "account", "accounts", "profile", "login", "logout",
  "signin", "signout", "signup", "register", "invitations",
  "docs", "assets", "static", "health", "status", "security", "billing",
]);

export function teamSlugError(value: string): string | null {
  if (!/^[a-z0-9]{4,64}$/.test(value))
    return "Team URL must contain 4–64 lowercase letters or numbers";
  if (reservedTeamSlugs.has(value))
    return "Please choose another team URL";
  return null;
}
