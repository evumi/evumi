/** Framework route metadata becomes a stable public path, never a guessed ID. */
export function normalizeRouteTemplate(template: string): string {
  if (!template.startsWith("/") || template.startsWith("//") || /[#\s\\]/.test(template))
    throw new Error("Route templates must be absolute paths without query strings or hashes");
  return template.split("/").filter((segment) => !/^\([^/]*\)$/.test(segment)).map((segment) => {
    const optionalCatchAll = segment.match(/^\[\[\.\.\.(\w+)\]\]$/);
    if (optionalCatchAll) return `:${optionalCatchAll[1]}*`;
    const catchAll = segment.match(/^\[\.\.\.(\w+)\]$/);
    if (catchAll) return `:${catchAll[1]}+`;
    const next = segment.match(/^\[(\w+)\]$/);
    if (next) return `:${next[1]}`;
    const optional = segment.match(/^\{-\$(\w+)\}$/);
    if (optional) return `:${optional[1]}?`;
    if (segment === "$" || segment === "*") return ":splat*";
    const tanstack = segment.match(/^\$(\w+)$/);
    if (tanstack) return `:${tanstack[1]}`;
    const vue = segment.match(/^:(\w+)\(\.\*\)([+*]?)$/);
    if (vue) return `:${vue[1]}${vue[2] || "*"}`;
    if (/^:\w+[?*+]?$/.test(segment)) return segment;
    if (/[?\[\]{}:$()]/.test(segment)) throw new Error(`Unsupported route segment: ${segment}. Provide a simple :parameter template.`);
    return segment;
  }).join("/") || "/";
}
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function compileRoutes(patterns: readonly string[] = []) {
  return patterns.map((raw) => {
    const template = normalizeRouteTemplate(raw);
    let score = 0;
    const source = template.split("/").slice(1).filter(Boolean).map((part) => {
      if (!part.startsWith(":")) { score += 10; return "/" + escapeRegex(part); }
      const modifier = part[part.length - 1];
      score += modifier === "*" ? -5 : modifier === "+" ? -4 : modifier === "?" ? 0 : 1;
      if (modifier === "*") return "(?:/.*)?";
      if (modifier === "+") return "/.+";
      if (modifier === "?") return "(?:/[^/]+)?";
      return "/[^/]+";
    }).join("");
    return { template, score, matcher: new RegExp(`^${source}/?$`) };
  }).sort((a, b) => b.score - a.score);
}
export type CompiledRoutes = ReturnType<typeof compileRoutes>;
export const campaignParameters = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "ref", "source"] as const;
export function reportUrl(url: string, routes: CompiledRoutes, template?: string, includeSearchParams: readonly string[] = campaignParameters) {
  const actual = new URL(url);
  if (!/^https?:$/.test(actual.protocol)) throw new Error("Only HTTP(S) page URLs can be tracked");
  // Build explicitly: URL.pathname encodes '?' in optional parameter templates.
  const query = new URLSearchParams();
  for (const name of includeSearchParams) for (const value of actual.searchParams.getAll(name)) query.append(name, value);
  return actual.origin + reportPath(actual.pathname, routes, template) + (query.size ? `?${query}` : "");
}
/** The path reported for a pathname: an explicit template, else the first matching pattern, else the pathname. */
export function reportPath(pathname: string, routes: CompiledRoutes, template?: string) {
  const path = template ? normalizeRouteTemplate(template) : routes.find((route) => route.matcher.test(pathname))?.template || pathname;
  // Report optional/repeated params using the same :name spelling, independent of router grammar.
  return path.replace(/(:\w+)[?*+]/g, "$1");
}
