import { hashKey, type QueryClient } from "@tanstack/react-query";
import type { ReportFilter, Site } from "@evumi/shared";
import { calendarDate, type DateSelection } from "./report-range";

export type ReportScope = {
  site: Site;
  start: number;
  end: number;
  filters: ReportFilter[];
  includeImported?: boolean;
  interval?: "minute" | "hour" | "day" | "month";
  refreshWindow?: string;
};

export function reportRefreshWindow(selection: DateSelection, now: number, timezone: string) {
  return hashKey([selection, calendarDate(now, timezone)]);
}

/** Keep a successful snapshot while the same report advances to a newer cutoff.
 * Other dates, tenants, filters, dimensions and pagination never share snapshots.
 * Looking in the cache also supports useQueries (which has no previousData).
 */
export function reportQueryOptions<T>(client: QueryClient, scope: ReportScope, report: string, details: readonly unknown[] = []) {
  const identity = [report, scope.site.teamId, scope.site.id, hashKey([{
    team: scope.site.teamId, site: scope.site.id, timezone: scope.site.timezone,
    filters: scope.filters, imported: scope.includeImported, interval: scope.interval,
    window: scope.refreshWindow ?? [scope.start, scope.end],
  }, details])] as const;
  return {
    queryKey: [...identity, { start: scope.start, end: scope.end }] as const,
    placeholderData: (): T | undefined => {
      const snapshot = client.getQueryCache().findAll({ queryKey: identity })
        .filter(query => query.state.status === "success" && query.state.data !== undefined)
        .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)[0];
      return snapshot?.state.data as T | undefined;
    },
  };
}
