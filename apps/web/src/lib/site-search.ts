import { ERROR_FINGERPRINT, ERROR_NOISE_FINGERPRINT, canFilterDimension, validDashboardFilters, type Site } from "@evumi/shared";
import { periods, validDate, type DateSelection, type Period } from "./report-range";

const views = ["overview", "settings", "pages", "events", "sessions", "realtime", "retention", "vitals", "errors", "bots", "seo"] as const;
export const conversionPanels = ["goals", "properties", "funnels", "explore", "retention", "events"] as const;
export type EmbedTheme = "light" | "dark" | "system";
export type SiteSearch = DateSelection & {
  view: typeof views[number];
  period: Period;
  settingsTab: string;
  importSource: "csv" | "umami" | "ce" | "ga4";
  panel?: string;
  property?: string;
  google?: "denied";
  includeImported?: false;
  filters?: string;
  embed?: true;
  theme?: EmbedTheme;
  issue?: string;
};

/** Explicit property links can load their values while the menu's keys are pending. */
export function selectedReportProperty(site: Site, selected: string | undefined, keys: string[] | undefined) {
  if (selected && canFilterDimension(site, `prop:${selected}`)) return selected;
  return keys?.find(key => canFilterDimension(site, `prop:${key}`));
}

/** Only explicit report state belongs in links. Legacy days is read, never emitted. */
export function validateSiteSearch(s: Record<string, unknown>, settingSections: readonly string[]): SiteSearch {
  let filters: string | undefined;
  try {
    const parsed = validDashboardFilters(typeof s.filters === "string" ? JSON.parse(s.filters) : []);
    if (parsed.length) filters = JSON.stringify(parsed);
  } catch {}
  const text = (key: string) => typeof s[key] === "string" ? s[key] as string : undefined;
  const legacy: Record<number, Period> = { 1: "today", 7: "7d", 28: "28d", 30: "28d", 90: "91d", 91: "91d" };
  let period: Period = periods.some(p => p.id === s.period) ? s.period as Period : legacy[Number(s.days)] || "today";
  let from = text("from");
  let to = text("to");
  if (period === "custom" && (!validDate(from) || !validDate(to) || from > to)) {
    period = "today";
    from = undefined;
    to = undefined;
  }
  let comparison = ["previous_period", "previous_year", "custom"].includes(String(s.comparison)) ? s.comparison as DateSelection["comparison"] : undefined;
  let compareFrom = text("compareFrom");
  let compareTo = text("compareTo");
  if (comparison === "custom" && (!validDate(compareFrom) || !validDate(compareTo) || compareFrom > compareTo)) {
    comparison = undefined;
    compareFrom = undefined;
    compareTo = undefined;
  }
  const matchDayOfWeek = (comparison === "previous_period" || comparison === "previous_year") && (s.matchDayOfWeek === true || s.matchDayOfWeek === "true") ? true : undefined;
  const embed = s.embed === true || s.embed === "true" ? true : undefined;
  const theme = s.theme === "light" || s.theme === "dark" || s.theme === "system" ? s.theme : undefined;
  const rawIssue = text("issue");
  const issue = rawIssue && ERROR_FINGERPRINT.test(rawIssue) && rawIssue !== ERROR_NOISE_FINGERPRINT ? rawIssue : undefined;
  return {
    view: views.includes(s.view as typeof views[number]) ? s.view as SiteSearch["view"] : "overview",
    period,
    settingsTab: settingSections.includes(String(s.settingsTab)) ? String(s.settingsTab) : "general",
    importSource: s.importSource === "ce" || s.importSource === "ga4" || s.importSource === "umami" ? s.importSource : "csv",
    panel: conversionPanels.includes(s.panel as typeof conversionPanels[number]) ? String(s.panel) : undefined,
    property: text("property")?.slice(0, 200) || undefined,
    google: s.google === "denied" ? "denied" : undefined,
    includeImported: s.includeImported === false || s.includeImported === "false" ? false : undefined,
    filters,
    from, to,
    comparison,
    compareFrom, compareTo,
    matchDayOfWeek,
    embed,
    theme,
    issue,
  };
}

export function compactSiteSearch(s: Partial<SiteSearch>, view?: SiteSearch["view"]): Partial<SiteSearch> {
  const result: Partial<SiteSearch> = {};
  if (view === "settings") return s.google === "denied" ? { google: "denied" } : {};
  if (s.period && s.period !== "today") result.period = s.period;
  if (s.period === "custom") { result.from = s.from; result.to = s.to; }
  if (s.comparison && s.period !== "realtime") {
    result.comparison = s.comparison;
    if (s.comparison === "custom") { result.compareFrom = s.compareFrom; result.compareTo = s.compareTo; }
    else if (s.matchDayOfWeek === true) result.matchDayOfWeek = true;
  }
  if (s.filters) result.filters = s.filters;
  if (s.includeImported === false) result.includeImported = false;
  if (s.embed === true) result.embed = true;
  if (s.theme === "light" || s.theme === "dark" || s.theme === "system") result.theme = s.theme;
  if (!view || view === "overview") {
    if (s.panel && s.panel !== "goals") result.panel = s.panel;
    if (s.panel === "properties" && s.property) result.property = s.property;
  }
  if (s.google === "denied" && (!view || view === "seo")) result.google = s.google;
  if (s.issue && (!view || view === "errors")) result.issue = s.issue;
  return Object.fromEntries(Object.entries(result).filter(([, value]) => value !== undefined));
}
