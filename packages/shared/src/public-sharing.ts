import { HttpError, object, type Site } from "./index";
import type { ReportDimension } from "./reports";

export const publicSections = [
  "sources",
  "pages",
  "geography",
  "devices",
  "goals",
  "properties",
  "funnels",
  "explore",
  "events",
  "sessions",
  "realtime",
  "seo",
  "bots",
  "retention",
  "vitals",
] as const;
export type PublicSection = (typeof publicSections)[number];
/**
 * Sections added after public sharing shipped. They stay private until an administrator
 * enables them, so stored settings without the key never start publishing a new report.
 */
const optInSections: readonly PublicSection[] = ["retention", "vitals"];
export type PublicSettings = {
  hideName: boolean;
  label: string;
  hidePaths: boolean;
  sections: Record<PublicSection, boolean>;
};
export function defaultPublicSettings(): PublicSettings {
  return {
    hideName: false,
    label: "***",
    hidePaths: false,
    sections: Object.fromEntries(
      publicSections.map((key) => [key, !optInSections.includes(key)]),
    ) as PublicSettings["sections"],
  };
}
export function validPublicSettings(raw: unknown): PublicSettings {
  const input = object(raw),
    sections = object(input.sections);
  const resolvedSections = Object.fromEntries(
    publicSections.map((key) => [
      key,
      optInSections.includes(key) && sections[key] === undefined ? false : sections[key],
    ]),
  );
  if (
    typeof input.hideName !== "boolean" ||
    typeof input.hidePaths !== "boolean" ||
    typeof input.label !== "string" ||
    !input.label.trim() ||
    input.label.length > 80 ||
    publicSections.some((key) => typeof resolvedSections[key] !== "boolean")
  )
    throw new HttpError(400, "Invalid public settings");
  return {
    hideName: input.hideName,
    hidePaths: input.hidePaths,
    label: input.label.trim(),
    sections: resolvedSections as PublicSettings["sections"],
  };
}
export function canViewSection(site: Site, section: string): boolean {
  if (!site.publicAccess || section === "overview") return true;
  const p = site.publicSettings || defaultPublicSettings();
  if (
    !publicSections.includes(section as PublicSection) ||
    !p.sections[section as PublicSection]
  )
    return false;
  // These detailed reports combine dimensions. Keep them private when any of
  // their constituent datasets is hidden, rather than offering a side channel.
  if (["sessions", "realtime", "bots", "seo"].includes(section)) {
    return (
      !p.hideName &&
      !p.hidePaths &&
      [
        "sources",
        "pages",
        "geography",
        "devices",
        "events",
        "properties",
      ].every((key) => p.sections[key as PublicSection])
    );
  }
  if (section === "explore")
    return !p.hidePaths && p.sections.pages && p.sections.events;
  if (section === "properties") return !p.hidePaths;
  return true;
}
export function dimensionSection(
  dimension: ReportDimension,
): PublicSection | null {
  if (dimension.startsWith("prop:")) return "properties";
  if (dimension === "goal") return "goals";
  if (dimension === "event") return "events";
  if (["page", "entry_page", "exit_page", "hostname"].includes(dimension))
    return "pages";
  if (["country", "region", "city"].includes(dimension)) return "geography";
  if (["browser", "browser_version", "os", "os_version", "device"].includes(dimension)) return "devices";
  if (
    [
      "source",
      "channel",
      "referrer",
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "utm_content",
      "utm_term",
    ].includes(dimension)
  )
    return "sources";
  return null;
}
export function canFilterDimension(
  site: Site,
  dimension: ReportDimension,
): boolean {
  if (!site.publicAccess) return true;
  const section = dimensionSection(dimension);
  if (!section || !canViewSection(site, section)) return false;
  if (site.publicSettings?.hideName && dimension === "hostname") return false;
  return !(
    site.publicSettings?.hidePaths &&
    ["page", "entry_page", "exit_page"].includes(dimension)
  );
}
export function requirePublicSection(site: Site, section: string) {
  if (!canViewSection(site, section))
    throw new HttpError(403, "This report is not public");
}
export const siteRouteKey = (site: Site) => site.routeKey || site.domain;
