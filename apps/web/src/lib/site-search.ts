import { validFilters } from "@evumi/shared";
import { periods, type DateSelection, type Period } from "./report-range";

const views = ["overview", "settings", "pages", "events", "sessions", "realtime", "bots", "seo"] as const;
export const conversionPanels = ["goals", "properties", "funnels", "explore", "events"] as const;
export type SiteSearch = DateSelection & {
  view: typeof views[number];
  period: Period;
  settingsTab: string;
  importSource: "csv" | "ce" | "ga4";
  panel?: string;
  property?: string;
  google?: "denied";
  includeImported?: false;
  filters?: string;
};

/** Only explicit report state belongs in links. Legacy days is read, never emitted. */
export function validateSiteSearch(s: Record<string, unknown>, settingSections: readonly string[]): SiteSearch {
  let filters: string | undefined;
  try {
    const parsed = validFilters(typeof s.filters === "string" ? JSON.parse(s.filters) : []);
    if (parsed.length) filters = JSON.stringify(parsed);
  } catch {}
  const text = (key: string) => typeof s[key] === "string" ? s[key] as string : undefined;
  const legacy: Record<number, Period> = { 1: "today", 7: "7d", 28: "28d", 30: "28d", 90: "91d", 91: "91d" };
  return {
    view: views.includes(s.view as typeof views[number]) ? s.view as SiteSearch["view"] : "overview",
    period: periods.some(p => p.id === s.period) ? s.period as Period : legacy[Number(s.days)] || "today",
    settingsTab: settingSections.includes(String(s.settingsTab)) ? String(s.settingsTab) : "general",
    importSource: s.importSource === "ce" || s.importSource === "ga4" ? s.importSource : "csv",
    panel: conversionPanels.includes(s.panel as typeof conversionPanels[number]) ? String(s.panel) : undefined,
    property: text("property")?.slice(0, 200) || undefined,
    google: s.google === "denied" ? "denied" : undefined,
    includeImported: s.includeImported === false || s.includeImported === "false" ? false : undefined,
    filters,
    from: text("from"), to: text("to"),
    comparison: ["previous_period", "previous_year", "custom"].includes(String(s.comparison)) ? s.comparison as DateSelection["comparison"] : undefined,
    compareFrom: text("compareFrom"), compareTo: text("compareTo"),
  };
}

export function compactSiteSearch(s: Partial<SiteSearch>): Partial<SiteSearch> {
  const result: Partial<SiteSearch> = {};
  if (s.view && s.view !== "overview") result.view = s.view;
  if (s.period && s.period !== "today") result.period = s.period;
  if (s.period === "custom") { result.from = s.from; result.to = s.to; }
  if (s.comparison && s.period !== "realtime") {
    result.comparison = s.comparison;
    if (s.comparison === "custom") { result.compareFrom = s.compareFrom; result.compareTo = s.compareTo; }
  }
  if (s.filters) result.filters = s.filters;
  if (s.includeImported === false) result.includeImported = false;
  if (s.view === "settings") {
    if (s.settingsTab && s.settingsTab !== "general") result.settingsTab = s.settingsTab;
    if (s.settingsTab === "imports" && s.importSource && s.importSource !== "csv") result.importSource = s.importSource;
  }
  if (!s.view || s.view === "overview") {
    if (s.panel && s.panel !== "goals") result.panel = s.panel;
    if (s.panel === "properties" && s.property) result.property = s.property;
  }
  if (s.google === "denied" && (s.view === "settings" || s.view === "seo")) result.google = s.google;
  return Object.fromEntries(Object.entries(result).filter(([, value]) => value !== undefined));
}
