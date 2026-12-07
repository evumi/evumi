import { useMemo, useState, type ComponentProps } from "react";
import { TrendChart } from "@evumi/ui";
import type { Site } from "@evumi/shared";
import type { TimeRange } from "../../lib/report-range";
import { annotationListStart, annotationMarkers } from "../../lib/annotations";
import {
  AddAnnotationButton, AnnotationDialog, AnnotationMarkers, annotationsAvailable, bucketStart, useAnnotations, type AnnotationDialogState,
} from "./annotations";

/**
 * The dashboard's trend chart with annotation markers, the add button and the dialog. Only the
 * dashboard renders it (OverviewChart's `annotations`); the analytics SDK build replaces this
 * module with a stub (packages/analytics-react/bundle.ts), so hosts never load or run it.
 */
export function AnnotatedTrendChart({ site, range, chart, annotationsStart }: { site: Site; range: TimeRange; chart: ComponentProps<typeof TrendChart>; annotationsStart?: number }) {
  // One list per site-timezone day, so rolling ranges keep their query across refreshes.
  const query = useAnnotations(site, annotationsStart ?? annotationListStart(range.start, site.timezone));
  const [dialog, setDialog] = useState<AnnotationDialogState | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const keys = useMemo(() => chart.data.map((p) => p.date), [chart.data]);
  const annotations = query.data?.annotations;
  const markers = useMemo(() => annotations ? annotationMarkers(annotations, keys, range, site.timezone) : [], [annotations, keys, range, site.timezone]);
  const byId = useMemo(() => new Map((annotations ?? []).map((a) => [a.id, a])), [annotations]);
  const markerKeys = useMemo(() => new Map(markers.map((marker) => [marker.id, marker.date])), [markers]);
  const canAnnotate = annotationsAvailable(site) && !!query.data?.canEdit;
  // Prefill: the point last picked on the chart, else now (or the end of a past range).
  const addAt = () => {
    // A live range ("today") ends at the last refresh, which can be a few seconds or minutes ago.
    const now = Date.now(), inRange = now >= range.start && now < range.end + 600000;
    if (picked && keys.includes(picked)) {
      const start = bucketStart(picked, site.timezone), next = keys[keys.indexOf(picked) + 1];
      return inRange && now >= start && (!next || now < bucketStart(next, site.timezone)) ? now : start;
    }
    return inRange ? now : range.end - 60000;
  };
  return <>
    <TrendChart
      {...chart}
      markers={markers}
      renderMarkers={(groups) => <AnnotationMarkers site={site} groups={groups} annotations={byId} canEdit={canAnnotate} keys={markerKeys} onDialog={setDialog} />}
      actions={canAnnotate ? <AddAnnotationButton onAdd={() => setDialog({ kind: "add", at: addAt() })} /> : undefined}
      onSelectDate={setPicked}
    />
    {dialog && <AnnotationDialog key={dialog.kind === "edit" ? dialog.annotation.id : "add"} site={site} state={dialog} onClose={() => setDialog(null)} />}
  </>;
}
