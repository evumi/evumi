/** Something to mark on the chart at a series point (`date` is a key of `data`). */
export type TrendMarker = { id: string; date: string };
/** Markers close together on screen share one target; `x`/`y` are its centre in chart pixels. */
export type TrendMarkerGroup = { ids: string[]; dates: string[]; x: number; y: number };
/** Height reserved above the plot for marker targets. */
export const markerBand = 28;

/** Groups markers whose targets would overlap: a group spans less than `spacing` pixels from its first marker. */
export function groupTrendMarkers(markers: readonly TrendMarker[], xs: Record<string, number>, top: number, spacing: number): TrendMarkerGroup[] {
	const placed = markers.filter((m) => Number.isFinite(xs[m.date])).sort((a, b) => xs[a.date]! - xs[b.date]!);
	const groups: TrendMarkerGroup[] = [];
	for (const marker of placed) {
		const x = xs[marker.date]!, last = groups.at(-1);
		if (last && x - last.x < spacing) {
			last.ids.push(marker.id);
			if (!last.dates.includes(marker.date)) last.dates.push(marker.date);
		} else groups.push({ ids: [marker.id], dates: [marker.date], x, y: top - markerBand / 2 });
	}
	return groups;
}
