import { HttpError } from "./index";
import { type ReportDimension, type dimensions } from "./reports";

/** A stable HTTP resource for each dashboard breakdown; the route fixes its dimension. */
export const breakdownCardPaths = {
  source: "/reports/sources",
  channel: "/reports/channels",
  utm_source: "/reports/utm-source",
  utm_medium: "/reports/utm-medium",
  utm_campaign: "/reports/utm-campaign",
  utm_content: "/reports/utm-content",
  utm_term: "/reports/utm-term",
  page: "/reports/pages",
  entry_page: "/reports/entry-pages",
  exit_page: "/reports/exit-pages",
  hostname: "/reports/hostnames",
  browser: "/reports/browsers",
  os: "/reports/operating-systems",
  device: "/reports/devices",
  country: "/reports/countries",
  region: "/reports/regions",
  city: "/reports/cities",
  event: "/reports/events",
} as const satisfies Record<(typeof dimensions)[number], string>;

export function breakdownCardPath(dimension: ReportDimension): string {
  if (dimension.startsWith("prop:")) return "/reports/property-values";
  if (dimension === "goal") throw new HttpError(400, "Goals are filters, not a breakdown dimension");
  return breakdownCardPaths[dimension as keyof typeof breakdownCardPaths];
}

/** Fixed route and body for one breakdown card; property keys travel as data, never in the path. */
export function breakdownCard(dimension: ReportDimension): { path: string; property?: string } {
  return { path: breakdownCardPath(dimension), property: dimension.startsWith("prop:") ? dimension.slice(5) : undefined };
}
