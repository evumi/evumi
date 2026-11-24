import { isSegmentFilter, maxReportFilters, type DashboardFilter, type ReportFilter, type SavedSegment, type SegmentFilter } from "@evumi/shared";

/** Pure filter-list helpers for saved segments, kept free of React for unit tests. */
export const reportFiltersOf = (filters: DashboardFilter[]) => filters.filter((f): f is ReportFilter => !isSegmentFilter(f));
export const segmentFilter = (id: string): SegmentFilter => ({ dimension: "segment", operator: "is", values: [id] });

/**
 * The URL filters after a segment update. When the applied segment was replaced with the current
 * filters it now holds them, so the URL keeps `[segment, ...other segment references]`, as after
 * "Save as segment"; otherwise null (unchanged). Keeping them would apply the filters twice and can
 * pass the 12-filter limit.
 */
export function filtersAfterSegmentUpdate(filters: DashboardFilter[], segmentId: string, usedCurrentFilters: boolean): DashboardFilter[] | null {
	if (!usedCurrentFilters || !filters.some((f) => isSegmentFilter(f) && f.values[0] === segmentId)) return null;
	return [segmentFilter(segmentId), ...filters.filter((f) => isSegmentFilter(f) && f.values[0] !== segmentId)];
}

/** Applying replaces any applied segment, as on Plausible, and keeps the other filters. */
export function applySegment(filters: DashboardFilter[], segment: SavedSegment): DashboardFilter[] {
	return [segmentFilter(segment.id), ...reportFiltersOf(filters)];
}
export const fits = (filters: DashboardFilter[], segment: SavedSegment) =>
	reportFiltersOf(filters).length + segment.filters.length <= maxReportFilters;

const filterWeight = (filter: DashboardFilter, segments?: SavedSegment[]) =>
	isSegmentFilter(filter) ? segments?.find((s) => s.id === filter.values[0])?.filters.length ?? 1 : 1;

/**
 * The number of report filters a dashboard filter list expands to on the server, where the
 * 12-filter limit applies. A segment that is not loaded (or unknown) counts as one; the server
 * still rejects an over-limit request.
 */
export const expandedFilterCount = (filters: DashboardFilter[], segments?: SavedSegment[]) =>
	filters.reduce((n, f) => n + filterWeight(f, segments), 0);

/** The leading filters that leave `room` filters free under the expanded limit. */
export function fitFilterLimit(filters: DashboardFilter[], segments: SavedSegment[] | undefined, room = 1): DashboardFilter[] {
	const kept: DashboardFilter[] = [];
	let count = 0;
	for (const f of filters) {
		const weight = filterWeight(f, segments);
		if (count + weight > maxReportFilters - room) break;
		kept.push(f);
		count += weight;
	}
	return kept;
}
