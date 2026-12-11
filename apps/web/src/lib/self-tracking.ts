import { findDocMeta } from "../features/docs/manifest";

const views = ["settings", "pages", "events", "sessions", "realtime", "retention", "vitals", "errors", "seo", "bots"];
const shareViews = ["pages", "events", "sessions", "realtime", "retention", "vitals", "seo", "bots"];
const sections = ["general", "visibility", "people", "goals", "properties", "annotations", "integrations", "imports", "installation", "ai", "mcp", "countries", "ip", "pages", "hostnames", "danger"];
const reservedRoots = new Set(["api", "oauth", "invitations", "share", "teams", "settings", "docs", "sites", "login", "register"]);
const publicPaths = new Set(["/", "/docs", "/sites", "/login", "/register"]);

export function normalizeTrackingHostname(value: string) {
  return value.trim().toLowerCase().replace(/^www\./, "");
}

export function isPublicSelfTrackingPath(path: string | null): boolean {
  return !!path && (publicPaths.has(path) || path.startsWith("/docs/"));
}

export function selfTrackingPath(pathname: string, legacyView = "overview") {
  if (!pathname.startsWith("/") || pathname.startsWith("//")) return null;
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  if (/^\/settings\/admin\/(teams|sites|email)$/.test(clean)) return clean;
  if (clean === "/docs") return "/docs";
  if (clean.startsWith("/docs/")) {
    const slug = clean.slice(6);
    if (slug === "index") return null;
    return findDocMeta(slug) ? `/docs/${slug}` : null;
  }
  if (["/", "/sites", "/sites/new", "/login", "/register"].includes(clean)) return clean;
  if (["/settings/profile", "/settings/security", "/settings/api-keys", "/settings/admin"].includes(clean)) return clean;
  if (/^\/teams\/[^/]+\/settings$/.test(clean)) return "/teams/:teamId/settings";
  const teamSection = clean.match(/^\/teams\/[^/]+\/settings\/(members|integrations|notifications|agents)$/);
  if (teamSection) return `/teams/:teamId/settings/${teamSection[1]}`;
  // Invitation IDs grant access when paired with mailbox proof; do not track them.
  if (clean.startsWith("/invitations/")) return null;
  const parts = clean.split("/").filter(Boolean);
  if (!parts.length) return null;
  if (parts[0] === "share") {
    if (!/^[a-z0-9]{6,64}$/.test(parts[1] || "")) return null;
    if (parts.length === 2) return "/share/:publicSiteId";
    if (parts.length === 3 && shareViews.includes(parts[2] || "")) return `/share/:publicSiteId/${parts[2]}`;
    return null;
  }
  if (reservedRoots.has(parts[0]!)) return null;
  if (parts.length === 2 && (parts[1] === "sites" || parts[1] === "rollup" || parts[1] === "boards")) return `/:teamSlug/${parts[1]}`;
  // Board IDs stay in the browser, like team slugs.
  if (parts.length === 3 && parts[1] === "boards") return "/:teamSlug/boards/:boardId";
  if (parts.length === 1) return `/:domain${views.includes(legacyView) ? "/" + legacyView : ""}`;
  if (parts.length === 2 && views.includes(parts[1] || "")) return `/:domain/${parts[1]}`;
  if (parts[1] === "settings" && sections.includes(parts[2] || "") && (parts.length === 3 || (parts.length === 4 && parts[2] === "imports" && ["csv", "umami", "ce", "ga4"].includes(parts[3] || "")))) return `/:domain/settings/${parts[2]}${parts.length === 4 ? "/" + parts[3] : ""}`;
  return null;
}

export function selfTrackingPageview(
  origin: string,
  pathname: string,
  searchStr: string,
  initialEntryPublic: boolean,
): { url: string; routeTemplate: string; captureReferrer: boolean } | null {
  const path = selfTrackingPath(pathname);
  if (!path) return null;
  // Skip transient legacy ?view= URLs on site/share routes before beforeLoad redirects them.
  if (new URLSearchParams(searchStr).has("view") && (path.startsWith("/:domain") || path.startsWith("/share/"))) return null;
  const publicPage = isPublicSelfTrackingPath(path);
  const cleanPath = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const query = publicPage && searchStr ? (searchStr.startsWith("?") ? searchStr : `?${searchStr}`) : "";
  return {
    // Keep the actual pathname for SPA deduplication; routeTemplate ensures tenant/team/share IDs never leave the browser.
    url: origin + cleanPath + query,
    routeTemplate: path,
    captureReferrer: publicPage && initialEntryPublic,
  };
}
