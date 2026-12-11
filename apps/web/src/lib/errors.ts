import type { DashboardFilter, ErrorOrigin, ErrorSort, Site } from "@evumi/shared";

/** Table header state to the server's order; the default lists the most frequent issue first. */
export function errorOrder(sorting: readonly { id: string; desc: boolean }[]): { sort: ErrorSort; direction: "asc" | "desc" } {
  const first = sorting[0];
  const sort: ErrorSort = first?.id === "visitors" ? "visitors" : first?.id === "lastSeen" ? "lastSeen" : first?.id === "firstSeen" ? "firstSeen" : "occurrences";
  return { sort, direction: first && !first.desc ? "asc" : "desc" };
}

/** Cache identity of the issue list. Site, dates, filters and list options are all part of it. */
export function errorsKey(site: Pick<Site, "id" | "teamId" | "timezone">, range: { start: number; end: number }, filters: readonly DashboardFilter[], options: Record<string, unknown>) {
  return ["errors", site.teamId, site.id, site.timezone, range.start, range.end, filters, options] as const;
}
export const errorIssueKey = (site: Pick<Site, "id" | "teamId" | "timezone">, range: { start: number; end: number }, filters: readonly DashboardFilter[], fingerprint: string) =>
  ["error-issue", site.teamId, site.id, site.timezone, range.start, range.end, filters, fingerprint] as const;

/** Goal and event filters select other events, so no error matches them; the view says so instead of suggesting the tracker is missing. */
export function filtersSelectOtherEvents(filters: readonly DashboardFilter[]): boolean {
  return filters.some((filter) => filter.dimension === "goal" || filter.dimension === "event");
}

/** Points of a polyline for a trend of equal slices in a width x height box; a flat trend sits on the baseline. */
export function sparklinePoints(trend: readonly number[], width: number, height: number): string {
  if (trend.length < 2) return "";
  const max = Math.max(1, ...trend), step = width / (trend.length - 1);
  return trend.map((value, i) => `${(i * step).toFixed(1)},${(height - 1 - (value / max) * (height - 2)).toFixed(1)}`).join(" ");
}

/** Start of slice `index` of a range cut into `buckets` equal slices, for labels and tooltips. */
export const bucketStart = (range: { start: number; end: number }, buckets: number, index: number) =>
  Math.round(range.start + ((range.end - range.start) * index) / buckets);

/** Message shown for an issue: the latest scrubbed message, else its type. */
export const issueTitle = (issue: { type: string; message: string }) => issue.message || issue.type;

export type IssueOrigin = Exclude<ErrorOrigin, "extension" | "opaque">;
