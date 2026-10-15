import { defaultStringifySearch, notFound, redirect, type SearchMiddleware, type SearchSchemaInput } from "@tanstack/react-router";
import { compactSiteSearch, validateSiteSearch, type SiteSearch } from "./site-search";

export const reportViews = ["pages", "events", "sessions", "realtime", "bots", "seo"] as const;
export type SiteView = "overview" | "settings" | typeof reportViews[number];
export const settingSections: readonly string[] = ["general", "visibility", "people", "goals", "properties", "integrations", "imports", "installation", "ai", "mcp", "countries", "ip", "pages", "hostnames", "danger"] as const;

export function importLocation(domain: string, source: "csv" | "ce" | "ga4") {
  return source === "csv"
    ? { to: "/$domain/settings/$section" as const, params: { domain, section: "imports" }, search: {} }
    : { to: "/$domain/settings/imports/$source" as const, params: { domain, source }, search: {} };
}

/** Resolve old navigation queries once. On deep links the path always wins. */
export function canonicalSiteLocation(pathname: string, search: SiteSearch) {
  const segments = pathname.split("/").filter(Boolean);
  const domain = segments[0];
  if (!domain) return null;
  let view: SiteView = "overview", section = "general", source = "csv";
  if (segments.length === 1) {
    view = search.view;
    section = search.settingsTab;
    source = search.importSource;
  } else if (segments[1] === "settings") {
    view = "settings";
    section = segments[2] || "general";
    source = segments[3] || "csv";
    if (!settingSections.includes(section as typeof settingSections[number]) || segments.length > 4 ||
      (segments.length === 4 && (section !== "imports" || !["csv", "ce", "ga4"].includes(source)))) return null;
  } else if (segments.length === 2 && reportViews.includes(segments[1] as typeof reportViews[number])) {
    view = segments[1] as SiteView;
  } else return null;
  const path = `/${domain}${view === "overview" ? "" : view === "settings" ? `/settings/${section}${section === "imports" && source !== "csv" ? `/${source}` : ""}` : `/${view}`}`;
  const clean = compactSiteSearch(search, view);
  return { pathname: path, search: clean, href: path + defaultStringifySearch(clean) };
}

const middleware: SearchMiddleware<SiteSearch> = ({ search, next }) => {
  const state = next(search);
  const clean = compactSiteSearch(state);
  // Start normalizes SSR URLs before beforeLoad. Keep legacy navigation until
  // that hook can move it into the pathname instead of losing the destination.
  if (state.view && state.view !== "overview") {
    clean.view = state.view;
    if (state.view === "settings") {
      if (state.settingsTab !== "general") clean.settingsTab = state.settingsTab;
      if (state.settingsTab === "imports" && state.importSource !== "csv") clean.importSource = state.importSource;
    }
  }
  return clean as SiteSearch;
};
export const siteRouteOptions = {
  validateSearch: (s: Record<string, unknown> & SearchSchemaInput) => validateSiteSearch(s, settingSections),
  search: { middlewares: [middleware] },
  beforeLoad: ({ search, location }: { search: SiteSearch; location: { pathname: string; searchStr: string } }) => {
    const destination = canonicalSiteLocation(location.pathname, search);
    if (!destination) throw notFound();
    if (destination.href !== location.pathname + location.searchStr) throw redirect({ href: destination.href, replace: true });
  },
};
