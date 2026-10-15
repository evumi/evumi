const views = ["settings", "pages", "events", "sessions", "realtime", "seo", "bots"];
const sections = ["general", "visibility", "people", "goals", "properties", "integrations", "imports", "installation", "ai", "mcp", "countries", "ip", "pages", "hostnames", "danger"];
export function selfTrackingPath(pathname: string, legacyView = "overview") {
  if (["/", "/sites", "/sites/new", "/login", "/register"].includes(pathname)) return pathname;
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length === 1) return `/:domain${views.includes(legacyView) ? "/" + legacyView : ""}`;
  if (parts.length === 2 && views.includes(parts[1] || "")) return `/:domain/${parts[1]}`;
  if (parts[1] === "settings" && sections.includes(parts[2] || "") && (parts.length === 3 || (parts.length === 4 && parts[2] === "imports" && ["csv", "ce", "ga4"].includes(parts[3] || "")))) return `/:domain/settings/${parts[2]}${parts.length === 4 ? "/" + parts[3] : ""}`;
  return null;
}
