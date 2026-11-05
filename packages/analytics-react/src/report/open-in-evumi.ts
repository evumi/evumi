import type { ReportState } from "../state";
import type { RangePreset } from "../time";
import type { HostState } from "../types";

// Every SDK preset is one of Evumi's own period ids with the same bounds (see time.ts).
const evumiPeriods: Record<RangePreset, string> = {
  today: "today",
  "24h": "24h",
  "7d": "7d",
  "28d": "28d",
  month: "month",
  "12mo": "12mo",
  all: "all",
};

/** Evumi's page for the bound site, or undefined when the provider is not in the state. */
export function evumiSiteUrl(state: HostState): string | undefined {
  const provider = state.providers.find((candidate) => candidate.id === state.connection?.providerId);
  if (!provider || !state.binding) return undefined;
  // The URL lands in an href, so only web origins are linked.
  let origin: URL;
  try {
    origin = new URL(provider.url);
  } catch {
    return undefined;
  }
  if (origin.protocol !== "https:" && origin.protocol !== "http:") return undefined;
  return `${origin.origin}/${encodeURIComponent(state.binding.site.domain)}`;
}

export function evumiReportUrl(siteUrl: string, range: ReportState["range"]): string {
  const query: Record<string, string> =
    "preset" in range
      ? { period: evumiPeriods[range.preset] }
      : { period: "custom", from: range.start, to: range.end };
  return `${siteUrl}?${new URLSearchParams(query).toString()}`;
}
