import {
  HttpError,
  canViewSection,
  canFilterDimension,
  dimensionSection,
  requirePublicSection,
  validDimension,
  object,
  type Site,
  type ReportFilter,
} from "@evumi/shared";
import type { ControlDatabase } from "@evumi/db";

export function authorizePublicReport(
  site: Site,
  input: Record<string, unknown>,
  filters: ReportFilter[] = [],
) {
  if (!site.publicAccess) return;
  for (const f of filters)
    if (!canFilterDimension(site, f.dimension))
      throw new HttpError(403, "This filter is not public");
  const report = input.report || "breakdown";
  if (report === "overview") return;
  if (report === "current-visitors") {
    if (!site.publicSettings?.sections.realtime)
      throw new HttpError(403, "This report is not public");
    return;
  }
  if (report === "details") {
    const kind = String(object(input.options).kind);
    if (!["pages", "events", "sessions", "realtime"].includes(kind))
      throw new HttpError(400, "Invalid report");
    requirePublicSection(site, kind);
    if (
      kind === "pages" &&
      site.publicSettings?.hidePaths &&
      object(input.options).search
    )
      throw new HttpError(403, "Path search is not public");
    return;
  }
  if (report === "session-timeline") {
    requirePublicSection(site, "sessions");
    return;
  }
  if (report === "breakdown") {
    const dimension = validDimension(input.dimension),
      section = dimensionSection(dimension);
    if (!section) throw new HttpError(403, "This dimension is not public");
    requirePublicSection(site, section);
    if (input.search && !canFilterDimension(site, dimension))
      throw new HttpError(403, "This search is not public");
    return;
  }
  if (report === "web-vitals" || report === "web-vitals-breakdown") {
    // Opt-in like retention. A ranking also needs its own dimension's section, and
    // page names stay private while paths are hidden: masked rows would rank nothing.
    requirePublicSection(site, "vitals");
    if (report === "web-vitals-breakdown") {
      const dimension = validDimension(input.dimension),
        section = dimensionSection(dimension);
      if (!section || !canFilterDimension(site, dimension))
        throw new HttpError(403, "This dimension is not public");
    }
    return;
  }
  // Error messages and stacks can name internal pages and code: never part of a public report.
  if (report === "errors" || report === "error-issue") throw new HttpError(403, "This report is not public");
  // Crawler counts are as public as the bot diagnostics beside them, and no more.
  const section = report === "funnel" ? "funnels" : report === "bot-crawls" ? "bots" : String(report);
  if (!["bots", "goals", "funnels", "explore", "properties"].includes(section))
    throw new HttpError(400, "Invalid report");
  requirePublicSection(site, section);
}

/** Public data is projected after querying; never mask internal tenant IDs or query scope. */
export function publicReportData<T>(
  db: ControlDatabase,
  site: Site,
  data: T,
  input: Record<string, unknown> = {},
): T {
  if (!site.publicAccess) return data;
  const p = site.publicSettings!;
  const domains = p.hideName
    ? db.sqlite
        .query<{ domain: string }, [string]>(
          "SELECT domain FROM site_domains WHERE site_id=?",
        )
        .all(site.id)
        .map((x) => x.domain)
        .filter(Boolean)
        .sort((a, b) => b.length - a.length)
    : [];
  const domainRegex = domains.length
    ? new RegExp(
        domains.map((d) => d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
        "gi",
      )
    : null;
  const maskText = (value: string): string => {
    if (p.hidePaths && (value.startsWith("/") || /^https?:\/\//i.test(value)))
      return "***";
    if (p.hideName && site.name && value === site.name) return p.label;
    if (domainRegex) {
      domainRegex.lastIndex = 0;
      value = value.replace(domainRegex, () => p.label);
    }
    return value;
  };
  const overview = input.report === "overview";
  const hideRevenue = !canViewSection(site, "goals");
  const pathRows =
    ["page", "entry_page", "exit_page"].includes(String(input.dimension)) ||
    (input.report === "details" && object(input.options).kind === "pages");
  const hostRows = input.dimension === "hostname";
  function project(value: unknown, context = "", depth = 0): unknown {
    if (typeof value === "string") {
      if (
        p.hidePaths &&
        ["pathname", "path", "entryPage", "exitPage"].includes(context)
      )
        return "***";
      if (p.hideName && ["hostname", "domain"].includes(context))
        return p.label;
      if (
        ((p.hidePaths && pathRows) || (p.hideName && hostRows)) &&
        ["name", "id"].includes(context)
      )
        return context === "id" ? "public" : "***";
      return maskText(value);
    }
    if (Array.isArray(value))
      return value.map((v) => project(v, context, depth + 1));
    if (!value || typeof value !== "object") return value;
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (hideRevenue && (key === "revenue" || key === "reportingRevenue"))
        continue;
      if (
        overview &&
        depth === 0 &&
        ["pages", "sources", "eventNames"].includes(key)
      ) {
        const section = key === "eventNames" ? "events" : key;
        result[key] = canViewSection(site, section)
          ? project(item, key, depth + 1)
          : [];
        continue;
      }
      // Goal and saved-funnel matching rules are management data. Public clients
      // select IDs and receive aggregates, never executable definitions.
      if (["customProps", "condition", "goalDefinitions"].includes(key))
        continue;
      if (
        key === "value" &&
        "kind" in value &&
        ["page", "event"].includes(String((value as { kind: unknown }).kind))
      ) {
        result[key] =
          input.report === "explore" ? project(item, key, depth + 1) : "***";
        continue;
      }
      if (p.hidePaths && context === "pages" && ["name", "id"].includes(key)) {
        result[key] = "***";
        continue;
      }
      result[key] = project(item, key, depth + 1);
    }
    return result;
  }
  return project(data) as T;
}
