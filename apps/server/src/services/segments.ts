import { segmentFilters, siteGoals, type ControlDatabase } from "@evumi/db";
import { expandStatsSegmentFilters, reportFiltersToStats, type Site } from "@evumi/shared";

/**
 * Stats v2 and MCP Stats tools: replaces top-level `["is","segment",[id]]` with the segment's filters,
 * translated to Stats form. Call after the site is authorized for `userId`; personal segments of
 * that user and the site's shared segments are visible.
 */
export function expandStatsSegments(db: ControlDatabase, userId: string, site: Pick<Site, "id">, query: Record<string, unknown>) {
  const filters = expandStatsSegmentFilters(query.filters, id =>
    reportFiltersToStats(segmentFilters(db, userId, site.id, id), siteGoals(db, site.id)));
  return filters === query.filters ? query : { ...query, filters };
}
