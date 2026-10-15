export function selfTrackingPath(pathname: string, view: string) {
  if (["/", "/sites", "/sites/new", "/login", "/register"].includes(pathname)) return pathname;
  if (!/^\/[^/]+\/?$/.test(pathname)) return null;
  const safeView = ["settings", "pages", "events", "sessions", "realtime", "seo", "bots"].includes(view) ? view : "overview";
  return `/:domain${safeView === "overview" ? "" : "/" + safeView}`;
}
