import { focusManager, hashKey, onlineManager, type QueryClient } from "@tanstack/react-query";
import type { DashboardFilter, Site } from "@evumi/shared";
import { calendarDate, type DateSelection } from "./report-range";

export type ReportScope = {
  site: Site;
  start: number;
  end: number;
  filters: DashboardFilter[];
  includeImported?: boolean;
  interval?: "minute" | "hour" | "day" | "month";
  refreshWindow?: string;
  /** Refresh fixed historical windows without changing their date/filter identity. */
  refreshAt?: number;
};

/** Request body for a card: the reporting scope without client-only cache identity. */
export function reportBody({ start, end, filters, includeImported, interval }: ReportScope) {
  return { start, end, filters, includeImported, interval };
}

/** Matches this site's dashboard card queries, which are keyed `[card, teamId, siteId, ...]`. */
export function siteReportQuery(site: Pick<Site, "id" | "teamId">) {
  return (query: { queryKey: readonly unknown[] }) => query.queryKey[1] === site.teamId && query.queryKey[2] === site.id;
}

/** A refetch would repeat the old cutoff; returning to the page advances it instead. */
export function onReportResume(refresh: () => void) {
  const stopFocus = focusManager.subscribe(focused => { if (focused) refresh(); });
  const stopOnline = onlineManager.subscribe(online => { if (online) refresh(); });
  return () => { stopFocus(); stopOnline(); };
}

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
    queryKey: [...identity, { start: scope.start, end: scope.end, refreshAt: scope.refreshAt }] as const,
    // The owner advances `end` on focus/reconnect (onReportResume). Refetching this
    // key would only re-read the old cutoff and block that refresh via isFetching.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    placeholderData: (): T | undefined => {
      const snapshot = client.getQueryCache().findAll({ queryKey: identity })
        .filter(query => query.state.status === "success" && query.state.data !== undefined)
        .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)[0];
      return snapshot?.state.data as T | undefined;
    },
  };
}
