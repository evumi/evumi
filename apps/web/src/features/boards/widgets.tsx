import * as m from "@evumi/i18n/messages";
import { getLocale } from "@evumi/i18n";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { hashKey, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleOff, EyeOff } from "lucide-react";
import { Button } from "@evumi/ui/components/button";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { FunnelChart } from "@evumi/ui/components/funnel-chart";
import { ErrorState, Sparkline, TrendChart, formatExactNumber, formatNumber } from "@evumi/ui";
import {
  breakdownCard,
  type BoardBreakdownWidget, type BoardFunnelWidget, type BoardMetric, type BoardMetricWidget, type BoardRealtimeWidget,
  type BoardSiteState, type BoardSiteWidget, type BoardTimeseriesWidget, type BoardWidget, type BoardWidgetKind,
  type DimensionReport, type Funnel, type FunnelResult, type OverviewCard, type Site,
} from "@evumi/shared";
import { api, ApiError } from "../../lib/api";
import { overviewCardData, overviewComparisonQueryOptions, overviewCurrentQueryOptions, type OverviewCardData } from "../../lib/overview-query";
import { reportBody, reportQueryOptions, reportRefreshWindow, type ReportScope } from "../../lib/report-query";
import { safeDateSelection, safeReportRange, seriesPoints, type DateSelection } from "../../lib/report-range";
import { MetricChange } from "../reports/metric-change";
import { dimensionLabel, ReportRows } from "../reports/report-rows";
import type { RequestLimiter } from "./request-limit";

const LazyRetentionView = lazy(() => import("../reports/retention-view").then((mod) => ({ default: mod.RetentionView })));

/** What every widget on a board shares: the selected dates, the refresh cutoff and the request queue. */
export type BoardRuntime = { selection: DateSelection; now: number; limit: RequestLimiter };

export const metricLabel = (metric: BoardMetric): string => ({
  visitors: m.unique_visitors_716b57, visits: m.total_visits_0339c6, pageviews: m.total_pageviews_def2fd,
  viewsPerVisit: m.views_per_visit_aa3b65, bounceRate: m.bounce_rate_2ec91d, visitDuration: m.visit_duration_a7d86f,
})[metric]();

export const widgetKindLabel = (kind: BoardWidgetKind): string => ({
  metric: m.board_kind_metric, timeseries: m.board_kind_timeseries, breakdown: m.board_kind_breakdown, funnel: m.board_kind_funnel,
  retention: m.board_kind_retention, realtime: m.board_kind_realtime, note: m.board_kind_note,
})[kind]();

/** The heading a widget shows when its author gave it none. */
export function widgetTitle(widget: BoardWidget): string {
  if (widget.title) return widget.title;
  switch (widget.kind) {
    case "metric": return metricLabel(widget.metric);
    case "timeseries": return widget.metrics.map(metricLabel).join(" · ");
    case "breakdown": return dimensionLabel(widget.dimension);
    case "note": return "";
    default: return widgetKindLabel(widget.kind);
  }
}

function formatDuration(seconds: number) {
  const whole = Math.round(seconds), minutes = Math.floor(whole / 60);
  return `${minutes}:${String(whole % 60).padStart(2, "0")}`;
}
type Totals = Pick<OverviewCard, "visitors" | "visits" | "pageviews" | "bounceRate" | "visitDuration">;
/** One metric of an overview response; views per visit is derived, as on the site dashboard. */
export function metricValue(data: Totals | undefined | null, metric: BoardMetric): number | null {
  if (!data) return null;
  if (metric === "viewsPerVisit") return data.visits && data.pageviews !== null ? data.pageviews / data.visits : null;
  return data[metric];
}
export function metricDisplay(metric: BoardMetric, value: number | null): string {
  if (value === null) return "—";
  if (metric === "viewsPerVisit") return value.toFixed(2);
  if (metric === "bounceRate") return `${value.toFixed(1)}%`;
  if (metric === "visitDuration") return formatDuration(value);
  return formatNumber(value);
}

/** True once the element has come near the viewport; widgets below the fold wait to load. */
export function useSeen<T extends Element>(): [RefObject<T | null>, boolean] {
  const ref = useRef<T>(null), [seen, setSeen] = useState(false);
  useEffect(() => {
    if (seen) return;
    const node = ref.current;
    if (!node) return;
    if (typeof IntersectionObserver !== "function") { setSeen(true); return; }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) { setSeen(true); observer.disconnect(); }
    }, { rootMargin: "200px 0px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [seen]);
  return [ref, seen];
}

/** A neutral placeholder: it never names the site and never looks like "no data". */
export function WidgetPlaceholder({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return <div className="flex h-full min-h-28 flex-col items-center justify-center gap-1.5 px-4 py-6 text-center">
    <span aria-hidden="true" className="text-muted-foreground [&>svg]:size-5">{icon}</span>
    <p className="text-sm font-medium">{title}</p>
    <p className="max-w-xs text-xs leading-5 text-muted-foreground">{children}</p>
  </div>;
}
export function UnavailableSite({ state }: { state: BoardSiteState }) {
  return state === "removed"
    ? <WidgetPlaceholder icon={<CircleOff />} title={m.board_widget_removed_title()}>{m.board_widget_removed_site()}</WidgetPlaceholder>
    : <WidgetPlaceholder icon={<EyeOff />} title={m.board_widget_no_access_title()}>{m.board_widget_no_access_help()}</WidgetPlaceholder>;
}
const SourceRemoved = ({ children }: { children: ReactNode }) =>
  <WidgetPlaceholder icon={<CircleOff />} title={m.board_widget_removed_title()}>{children}</WidgetPlaceholder>;

/** A report that no longer has its site, funnel or segment answers 404; lost access answers 403. */
function WidgetError({ error, retry }: { error: unknown; retry: () => void }) {
  if (error instanceof ApiError && error.status === 404) return <SourceRemoved>{error.message || m.board_widget_removed_source()}</SourceRemoved>;
  if (error instanceof ApiError && error.status === 403 && !error.code) return <UnavailableSite state="no_access" />;
  return <ErrorState error={error instanceof Error ? error : new Error(m.request_failed_126fbf())} retry={retry} />;
}
const Loading = ({ lines = 3 }: { lines?: number }) =>
  <div className="space-y-3 pt-1" aria-busy="true">{Array.from({ length: lines }, (_, i) => <Skeleton key={i} className="h-6" />)}</div>;

function useScope(site: Site, widget: BoardSiteWidget, runtime: BoardRuntime): { scope: ReportScope; selection: DateSelection } {
  return useMemo(() => {
    // Each site reads the board's dates in its own reporting timezone, as its dashboard does.
    const selection = safeDateSelection(runtime.selection, runtime.now, site.timezone);
    return {
      selection,
      scope: {
        site, ...safeReportRange(selection, runtime.now, site.timezone), includeImported: true, filters: widget.filters,
        refreshAt: runtime.now, refreshWindow: reportRefreshWindow(selection, runtime.now, site.timezone),
      },
    };
  }, [site, widget.filters, runtime.selection, runtime.now]);
}

/** The overview card's own queries, sent through the board's queue. Widgets on the same site and filters share them. */
function useOverview(scope: ReportScope, selection: DateSelection, runtime: BoardRuntime, enabled: boolean) {
  const client = useQueryClient(), limit = runtime.limit;
  const request = useMemo(() => <T,>(path: string, body: ReturnType<typeof reportBody>, signal?: AbortSignal) =>
    limit(() => api<T>(path, body, undefined, signal), signal), [limit]);
  const current = useQuery({ ...overviewCurrentQueryOptions(client, scope, selection, request), enabled });
  const comparison = useQuery(overviewComparisonQueryOptions(scope, selection, current.data, enabled && !current.isPlaceholderData, request));
  const data = current.data && overviewCardData(current.data, comparison.data, selection, scope.site.timezone);
  return { data, error: current.error || comparison.error, retry: () => void (current.error ? current.refetch() : comparison.refetch()) };
}

const emptyPoint = { visitors: 0, pageviews: 0, visits: 0, viewsPerVisit: null, bounceRate: null, visitDuration: null };
function comparisonPeriod(data: OverviewCardData, timezone: string) {
  if (!data.compare) return "";
  const locale = getLocale(), format = (at: number) => new Date(at).toLocaleDateString(locale, { timeZone: timezone });
  return `${format(data.compare.start)} – ${format(data.compare.end - 1)}`;
}

function MetricWidget({ widget, site, runtime, enabled }: { widget: BoardMetricWidget; site: Site; runtime: BoardRuntime; enabled: boolean }) {
  const { scope, selection } = useScope(site, widget, runtime);
  const { data, error, retry } = useOverview(scope, selection, runtime, enabled);
  const spark = useMemo(() => data
    ? seriesPoints(data.series, data.range, site.timezone, emptyPoint).map((point) => ({ hour: point.date, visitors: point[widget.metric] ?? 0 }))
    : [], [data, site.timezone, widget.metric]);
  if (error) return <WidgetError error={error} retry={retry} />;
  if (!data) return <Loading lines={2} />;
  const value = metricValue(data, widget.metric), previous = data.previous ? metricValue(data.previous, widget.metric) : undefined;
  const exact = value !== null && ["visitors", "visits", "pageviews"].includes(widget.metric) ? formatExactNumber(value) : undefined;
  return <div className="flex h-full min-w-0 flex-col justify-between gap-2">
    <p className="flex items-baseline gap-2 whitespace-nowrap">
      <strong title={exact} aria-label={exact} className="text-2xl leading-8 font-semibold tabular-nums">{metricDisplay(widget.metric, value)}</strong>
      {data.compare && <MetricChange current={value} previous={previous} reverse={widget.metric === "bounceRate"}
        description={m.metric_comparison_period({ period: comparisonPeriod(data, site.timezone), value: metricDisplay(widget.metric, previous ?? null) })} />}
    </p>
    {/* The numbers above are the text alternative; the curve only repeats them. */}
    {spark.length > 1 && <div aria-hidden="true" className="min-w-0"><Sparkline data={spark} /></div>}
  </div>;
}

function TimeseriesWidget({ widget, site, runtime, enabled }: { widget: BoardTimeseriesWidget; site: Site; runtime: BoardRuntime; enabled: boolean }) {
  const { scope, selection } = useScope(site, widget, runtime);
  const { data, error, retry } = useOverview(scope, selection, runtime, enabled);
  const [picked, setPicked] = useState<BoardMetric>(widget.metrics[0]!);
  const metric = widget.metrics.includes(picked) ? picked : widget.metrics[0]!;
  if (error) return <WidgetError error={error} retry={retry} />;
  if (!data) return <Skeleton className="h-64 w-full" />;
  const previousChart = selection.comparison && data.previous && "series" in data.previous && data.compare ? data.previous : undefined;
  const series = seriesPoints(data.series, data.range, site.timezone, emptyPoint);
  const previousSeries = previousChart ? seriesPoints(previousChart.series, data.compare!, site.timezone, emptyPoint) : undefined;
  return <div className="min-w-0">
    <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-1 px-2 sm:px-5">
      {widget.metrics.map((id) => {
        const value = metricValue(data, id);
        const summary = <>
          <span className="text-xs text-muted-foreground">{metricLabel(id)}</span>
          <strong className="text-base font-semibold tabular-nums">{metricDisplay(id, value)}</strong>
        </>;
        // One metric is a label; two are a choice of which curve to draw.
        return widget.metrics.length > 1
          ? <Button key={id} variant="ghost" size="sm" aria-pressed={metric === id} className={`h-auto gap-2 px-2 py-1 ${metric === id ? "bg-muted" : ""}`} onClick={() => setPicked(id)}>{summary}</Button>
          : <span key={id} className="inline-flex items-baseline gap-2 px-2 py-1">{summary}</span>;
      })}
    </div>
    <TrendChart data={series.map((point, i) => ({ ...point, comparison: previousSeries?.[i]?.[metric] ?? null }))} metric={metric}
      timezone={site.timezone} interval={data.range.interval} comparing={!!previousSeries} />
    {data.comparisonFailed && <p role="status" className="px-5 text-xs text-muted-foreground">{m.metric_comparison_unavailable()}</p>}
  </div>;
}

function BreakdownWidget({ widget, site, runtime, enabled }: { widget: BoardBreakdownWidget; site: Site; runtime: BoardRuntime; enabled: boolean }) {
  const client = useQueryClient(), { scope } = useScope(site, widget, runtime), card = breakdownCard(widget.dimension);
  const query = useQuery({
    ...reportQueryOptions<DimensionReport>(client, scope, card.path, [widget.dimension, widget.limit]),
    enabled,
    queryFn: ({ signal }: { signal: AbortSignal }) => runtime.limit(() => api<DimensionReport>(`/api/sites/${site.id}${card.path}`, {
      ...reportBody(scope), property: card.property, limit: widget.limit,
    }, undefined, signal), signal),
  });
  if (query.error) return <WidgetError error={query.error} retry={() => void query.refetch()} />;
  if (!query.data) return <Loading lines={5} />;
  // Rows are read-only here: a board has no filter bar for a click to change.
  return <ReportRows data={query.data} dimension={widget.dimension} domain={site.domain} filterable={false} onFilter={() => {}} />;
}

function FunnelWidget({ widget, site, runtime, enabled }: { widget: BoardFunnelWidget; site: Site; runtime: BoardRuntime; enabled: boolean }) {
  const client = useQueryClient(), { scope } = useScope(site, widget, runtime);
  const list = useQuery({ queryKey: ["funnels", site.id], queryFn: () => api<Funnel[]>(`/api/sites/${site.id}/funnels`), enabled });
  const funnel = list.data?.find((f) => f.id === widget.funnelId);
  const report = useQuery({
    ...reportQueryOptions<FunnelResult>(client, scope, "funnel-result", [funnel?.id, funnel?.version]),
    enabled: enabled && !!funnel,
    queryFn: ({ signal }: { signal: AbortSignal }) => runtime.limit(() => api<FunnelResult>(`/api/sites/${site.id}/reports/funnel`, {
      ...reportBody(scope), funnelId: funnel!.id, definition: funnel!.definition,
    }, undefined, signal), signal),
  });
  const error = list.error || report.error;
  if (error) return <WidgetError error={error} retry={() => void (list.error ? list.refetch() : report.refetch())} />;
  if (list.isSuccess && !funnel) return <SourceRemoved>{m.board_widget_removed_funnel()}</SourceRemoved>;
  if (!report.data) return <Loading lines={4} />;
  return <>
    <p className="mb-3 truncate text-xs text-muted-foreground" title={funnel!.name}>{funnel!.name}</p>
    <FunnelChart result={report.data} />
  </>;
}

function RealtimeWidget({ widget, site, runtime, enabled }: { widget: BoardRealtimeWidget; site: Site; runtime: BoardRuntime; enabled: boolean }) {
  const query = useQuery({
    // "Current" is the server's clock: the board's dates do not apply, only the widget's filters.
    queryKey: ["board-current-visitors", site.id, hashKey([widget.filters])],
    queryFn: ({ signal }: { signal: AbortSignal }) => runtime.limit(() => api<{ currentVisitors: number }>(`/api/sites/${site.id}/reports/current-visitors`, { filters: widget.filters }, undefined, signal), signal),
    enabled,
    refetchInterval: 15000,
  });
  if (query.error) return <WidgetError error={query.error} retry={() => void query.refetch()} />;
  if (!query.data) return <Loading lines={2} />;
  const count = query.data.currentVisitors;
  return <div className="flex h-full flex-col justify-center gap-1">
    <p className="flex items-center gap-2">
      <span aria-hidden="true" className={`size-2 rounded-full ${count ? "bg-success" : "bg-muted-foreground/50"}`} />
      <strong className="text-2xl leading-8 font-semibold tabular-nums" title={formatExactNumber(count)}>{formatNumber(count)}</strong>
    </p>
    <p className="text-xs text-muted-foreground">{m.board_realtime_caption()}</p>
  </div>;
}

function RetentionWidget({ widget, site, runtime }: { widget: BoardSiteWidget; site: Site; runtime: BoardRuntime }) {
  const { scope } = useScope(site, widget, runtime);
  return <Suspense fallback={<Skeleton className="h-64 w-full" />}><LazyRetentionView scope={scope} embedded /></Suspense>;
}

/**
 * The body of one widget. `site` is the reader's view of the widget's site, when they may open
 * it; without one the widget shows why and asks the server for nothing.
 */
export function WidgetContent({ widget, site, unavailable, runtime, enabled }: {
  widget: BoardWidget; site?: Site; unavailable?: BoardSiteState; runtime: BoardRuntime; enabled: boolean;
}) {
  // Plain text only: no HTML or Markdown is interpreted, line breaks are kept.
  if (widget.kind === "note") return <p className="text-sm leading-6 break-words whitespace-pre-wrap">{widget.text}</p>;
  if (!site) return <UnavailableSite state={unavailable ?? "removed"} />;
  switch (widget.kind) {
    case "metric": return <MetricWidget widget={widget} site={site} runtime={runtime} enabled={enabled} />;
    case "timeseries": return <TimeseriesWidget widget={widget} site={site} runtime={runtime} enabled={enabled} />;
    case "breakdown": return <BreakdownWidget widget={widget} site={site} runtime={runtime} enabled={enabled} />;
    case "funnel": return <FunnelWidget widget={widget} site={site} runtime={runtime} enabled={enabled} />;
    case "realtime": return <RealtimeWidget widget={widget} site={site} runtime={runtime} enabled={enabled} />;
    case "retention": return enabled ? <RetentionWidget widget={widget} site={site} runtime={runtime} /> : <Skeleton className="h-64 w-full" />;
  }
}

