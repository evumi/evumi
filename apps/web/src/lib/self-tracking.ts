const views = ["settings", "pages", "events", "sessions", "realtime", "seo", "bots"];
const sections = ["general", "visibility", "people", "goals", "properties", "integrations", "imports", "installation", "ai", "mcp", "countries", "ip", "pages", "hostnames", "danger"];
export function selfTrackingPath(pathname: string, legacyView = "overview") {
  if (/^\/settings\/admin\/(teams|sites)$/.test(pathname)) return pathname;
  if (pathname === "/docs" || pathname.startsWith("/docs/")) return "/docs";
  if (["/", "/sites", "/sites/new", "/login", "/register"].includes(pathname)) return pathname;
  if (["/settings/profile", "/settings/security", "/settings/api-keys", "/settings/admin"].includes(pathname)) return pathname;
  if (/^\/teams\/[^/]+\/settings$/.test(pathname)) return "/teams/:teamId/settings";
  const teamSection = pathname.match(/^\/teams\/[^/]+\/settings\/(members|integrations)$/);
  if (teamSection) return `/teams/:teamId/settings/${teamSection[1]}`;
  // Invitation IDs grant access when paired with mailbox proof; do not track them.
  if (pathname.startsWith("/invitations/")) return null;
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length === 1) return `/:domain${views.includes(legacyView) ? "/" + legacyView : ""}`;
  if (parts.length === 2 && views.includes(parts[1] || "")) return `/:domain/${parts[1]}`;
  if (parts[1] === "settings" && sections.includes(parts[2] || "") && (parts.length === 3 || (parts.length === 4 && parts[2] === "imports" && ["csv", "ce", "ga4"].includes(parts[3] || "")))) return `/:domain/settings/${parts[2]}${parts.length === 4 ? "/" + parts[3] : ""}`;
  return null;
}
