import * as m from "@evumi/i18n/messages";
import { getLocale } from "@evumi/i18n";
import { Card } from "@evumi/ui/components/card";
import { Button } from "@evumi/ui/components/button";
import { TrendChart, formatNumber, formatExactNumber } from "@evumi/ui";
import type { Site, OverviewCard } from "@evumi/shared";
import { seriesPoints, type DateSelection } from "../../lib/report-range";
import type { OverviewCardData } from "../../lib/overview-query";
import { MetricChange } from "./metric-change";
import { HistoryNote } from "./history-note";
import { useMemo, useState } from "react";
import { annotationMarkers } from "../../lib/annotations";
import {
  AddAnnotationButton, AnnotationDialog, AnnotationMarkers, annotationsAvailable, bucketStart, useAnnotations, type AnnotationDialogState,
} from "./annotations";

function formatDuration(seconds: number) {
  const whole = Math.round(seconds),
    minutes = Math.floor(whole / 60);
  return `${minutes}:${String(whole % 60).padStart(2, "0")}`;
}
export type OverviewMetric = "visitors" | "visits" | "pageviews" | "viewsPerVisit" | "bounceRate" | "visitDuration";
export function OverviewChart({ data, selection, site, metric, setMetric, locale }: { data: OverviewCardData; selection: DateSelection; site: Site; metric: OverviewMetric; setMetric: (metric: OverviewMetric) => void; locale?: "en" | "zh-CN" }) {
  const previousChart = data.previous && "series" in data.previous ? data.previous : undefined;
  const empty = {
      visitors: 0,
      pageviews: 0,
      visits: 0,
      viewsPerVisit: null,
      bounceRate: null,
      visitDuration: null,
    },
    series = seriesPoints(data.series, data.range, site.timezone, empty),
    previousSeries =
      selection.comparison && previousChart && data.compare
        ? seriesPoints(previousChart.series, data.compare, site.timezone, empty)
        : undefined;
  const annotationQuery = useAnnotations(site, data.range.start);
  const [annotationDialog, setAnnotationDialog] = useState<AnnotationDialogState | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const keys = useMemo(() => series.map((p) => p.date), [series]);
  const annotations = annotationQuery.data?.annotations;
  const markers = useMemo(() => annotations ? annotationMarkers(annotations, keys, data.range, site.timezone) : [], [annotations, keys, data.range, site.timezone]);
  const byId = useMemo(() => new Map((annotations ?? []).map((a) => [a.id, a])), [annotations]);
  const markerKeys = useMemo(() => new Map(markers.map((marker) => [marker.id, marker.date])), [markers]);
  const canAnnotate = annotationsAvailable(site) && !!annotationQuery.data?.canEdit;
  // Prefill: the point last picked on the chart, else now (or the end of a past range).
  const addAt = () => {
    // A live range ("today") ends at the last refresh, which can be a few seconds or minutes ago.
    const now = Date.now(), inRange = now >= data.range.start && now < data.range.end + 600000;
    if (picked && keys.includes(picked)) {
      const start = bucketStart(picked, site.timezone), next = keys[keys.indexOf(picked) + 1];
      return inRange && now >= start && (!next || now < bucketStart(next, site.timezone)) ? now : start;
    }
    return inRange ? now : data.range.end - 60000;
  };
  const comparisonPeriod = data.compare ? `${new Date(data.compare.start).toLocaleString((locale ?? getLocale()), { timeZone: site.timezone })} – ${new Date(data.compare.end).toLocaleString((locale ?? getLocale()), { timeZone: site.timezone })} (${site.timezone})` : "";
  const metrics = [
    {
      id: "visitors",
      label: m.unique_visitors_716b57({}, { locale }),
      value:
        data.visitors === null
          ? "—"
          : formatNumber(data.visitors),
    },
    {
      id: "visits",
      label: m.total_visits_0339c6({}, { locale }),
      value:
        data.visits === null
          ? "—"
          : formatNumber(data.visits),
    },
    {
      id: "pageviews",
      label: m.total_pageviews_def2fd({}, { locale }),
      value:
        data.pageviews === null
          ? "—"
          : formatNumber(data.pageviews),
    },
    {
      id: "viewsPerVisit",
      label: m.views_per_visit_aa3b65({}, { locale }),
      value:
        data.visits && data.pageviews !== null
          ? (data.pageviews / data.visits).toFixed(2)
          : "—",
    },
    {
      id: "bounceRate",
      label: m.bounce_rate_2ec91d({}, { locale }),
      value: data.bounceRate === null ? "—" : `${data.bounceRate.toFixed(1)}%`,
    },
    {
      id: "visitDuration",
      label: m.visit_duration_a7d86f({}, { locale }),
      value:
        data.visitDuration === null ? "—" : formatDuration(data.visitDuration),
    },
  ];
  return (
      <Card className="gap-0 overflow-hidden py-0">
        <div className="flex min-w-0 overflow-x-auto overscroll-x-contain px-2 pt-2 pb-4">
          {metrics.map((item, i) => (
            <div
              key={item.id}
              className={`${i > 0 ? "border-l" : ""} min-w-[10.5rem] flex-1 border-border px-2`}
            >
              <Button
                variant="ghost"
                aria-pressed={metric === item.id}
                className={`h-auto w-full min-w-0 flex-col items-start gap-1 rounded-md px-2 py-2 ${metric === item.id ? "bg-muted" : ""}`}
                onClick={() => setMetric(item.id as typeof metric)}
              >
                <span className="whitespace-nowrap text-xs font-medium text-muted-foreground">
                  {item.label}
                </span>
                <span className="flex w-full items-baseline gap-2 whitespace-nowrap">
                <strong title={["visitors","visits","pageviews"].includes(item.id)?formatExactNumber(data[item.id as "visitors"|"visits"|"pageviews"]):undefined} aria-label={["visitors","visits","pageviews"].includes(item.id)?formatExactNumber(data[item.id as "visitors"|"visits"|"pageviews"]):undefined} className="text-xl leading-7 font-semibold tabular-nums sm:text-2xl">
                  {item.value}
                </strong>
                {data.compare && (
                  <MetricChange
                    locale={locale}
                    current={
                      item.id === "viewsPerVisit"
                        ? data.visits && data.pageviews !== null
                          ? data.pageviews / data.visits
                          : null
                        : (data[item.id as keyof OverviewCard] as number | null)
                    }
                    previous={
                      item.id === "viewsPerVisit"
                        ? data.previous?.visits &&
                          data.previous.pageviews !== null
                          ? data.previous.pageviews / data.previous.visits
                          : null
                        : (data.previous?.[item.id as Exclude<OverviewMetric, "viewsPerVisit">] as
                            | number
                            | null)
                    }
                    reverse={item.id === "bounceRate"}
                    description={data.previous ? m.metric_comparison_period({ period: comparisonPeriod, value: item.id === "viewsPerVisit" ? (data.previous.visits && data.previous.pageviews !== null ? (data.previous.pageviews / data.previous.visits).toFixed(2) : "—") : item.id === "visitDuration" ? (data.previous.visitDuration === null ? "—" : formatDuration(data.previous.visitDuration)) : item.id === "bounceRate" ? (data.previous.bounceRate === null ? "—" : `${data.previous.bounceRate.toFixed(1)}%`) : formatExactNumber(data.previous[item.id as "visitors" | "visits" | "pageviews"]) }, { locale }) : data.comparisonFailed ? m.metric_comparison_unavailable({}, { locale }) : m.loading_21bd73({}, { locale })}
                  />
                )}
                </span>
              </Button>
            </div>
          ))}
        </div>
        <TrendChart
          locale={locale}
          data={series.map((point, i) => ({
            ...point,
            comparison: previousSeries?.[i]?.[metric] ?? null,
          }))}
          metric={metric}
          timezone={site.timezone}
          interval={data.range.interval}
          comparing={!!selection.comparison && !!previousChart}
          {...(annotationsAvailable(site) ? {
            markers,
            renderMarkers: (groups) => <AnnotationMarkers site={site} groups={groups} annotations={byId} canEdit={canAnnotate} keys={markerKeys} onDialog={setAnnotationDialog} />,
            actions: canAnnotate ? <AddAnnotationButton onAdd={() => setAnnotationDialog({ kind: "add", at: addAt() })} /> : undefined,
            onSelectDate: setPicked,
          } : {})}
        />
        {annotationDialog && <AnnotationDialog key={annotationDialog.kind === "edit" ? annotationDialog.annotation.id : "add"} site={site} state={annotationDialog} onClose={() => setAnnotationDialog(null)} />}
        <div className="px-4 pb-2">
          {data.comparisonFailed && <p role="status" className="mt-2 text-xs text-muted-foreground">{m.metric_comparison_unavailable({}, { locale })}</p>}
          {(data.seriesInterval || previousChart?.seriesInterval) && (
            <p className="mt-3 px-2 text-xs text-muted-foreground">{m.includes_daily_historical_aggregates_trends_800e45({}, { locale })}</p>
          )}
          <HistoryNote history={data.history} label={m.overview_data_sources_81abe7({}, { locale })} />
          {data.previous && (
            <HistoryNote
              history={data.previous.history}
              label={m.comparison_data_sources_d7f5c9({}, { locale })}
            />
          )}
        </div>
        {selection.comparison && data.previous && data.compare && (
          <p className="px-5 pb-4 text-xs text-muted-foreground">
            {m.compare_bc4b2d({}, { locale })}{" "}
            {new Date(data.compare.start).toLocaleDateString((locale ?? getLocale()), {
              timeZone: site.timezone,
            })}{" "}
            –{" "}
            {new Date(data.compare.end - 1).toLocaleDateString((locale ?? getLocale()), {
              timeZone: site.timezone,
            })}{" "}
            ·{" "}
            <span className="inline-block w-5 border-t border-dashed border-muted-foreground" />{" "}
            {m.dashed_line_comparison_period_265314({}, { locale })} </p>
        )}
      </Card>
  );
}
