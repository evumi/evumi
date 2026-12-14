import { useDeferredValue, useMemo, useState } from "react";
import { hashKey, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import {
  WEB_VITAL_THRESHOLDS,
  coreWebVitals,
  siteRouteKey,
  webVitalCardPaths,
  webVitalNames,
  type DashboardFilter,
  type ReportDimension,
  type Site,
  type WebVitalDimension,
  type WebVitalName,
  type WebVitalRating,
  type WebVitalStat,
  type WebVitalsBreakdown,
  type WebVitalsReport,
} from "@evumi/shared";
import { EmptyState, ErrorState, TrendChart, VolumeChart, formatExactNumber, formatNumber, type VolumeChartPoint } from "@evumi/ui";
import { DataTable, type SortingState } from "@evumi/data-table";
import { Button } from "@evumi/ui/components/button";
import { Card, CardContent } from "@evumi/ui/components/card";
import { Input } from "@evumi/ui/components/input";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@evumi/ui/components/tabs";
import { ChevronLeft, ChevronRight, Code2, ExternalLink, Search, X } from "lucide-react";
import { api } from "../../lib/api";
import { metricComparisonRange } from "../../lib/metric-comparison";
import { reportRefreshWindow } from "../../lib/report-query";
import { dayStart, safeDateSelection, safeReportRange, type DateSelection, type TimeRange } from "../../lib/report-range";
import {
  coreWebVitalsAssessment,
  filtersSelectOtherEvents,
  formatVital,
  overallPerformanceScore,
  ratingShares,
  samplesMissing,
  vitalAxisFloor,
  vitalDimensionsFor,
  vitalOrder,
  vitalTrend,
  vitalsKey,
  vitalsRankingId,
  vitalsRankingKey,
} from "../../lib/web-vitals";
import { BrandIcon } from "./brand-icon";
import { MetricChange } from "./metric-change";
import { reportPageUrl } from "./page-url";
import { reportTabClass } from "./report-panel";
import { brandTarget, dimensionLabel, displayName } from "./report-rows";

const metricNames: Record<WebVitalName, () => string> = {
  LCP: () => m.vitals_metric_lcp(),
  INP: () => m.vitals_metric_inp(),
  CLS: () => m.vitals_metric_cls(),
  FCP: () => m.vitals_metric_fcp(),
  TTFB: () => m.vitals_metric_ttfb(),
};

const ratingLabels: Record<WebVitalRating, () => string> = {
  good: () => m.vitals_rating_good(),
  "needs-improvement": () => m.vitals_rating_needs_improvement(),
  poor: () => m.vitals_rating_poor(),
};

/** Clean semantic Web Vitals tokens from theme.css (emerald / amber / coral red). Graphic marks use vivid tones; text uses AA-accessible tones. */
const ratingColors: Record<WebVitalRating, string> = {
  good: "var(--vital-good)",
  "needs-improvement": "var(--vital-needs)",
  poor: "var(--vital-poor)",
};

const ratingTextColors: Record<WebVitalRating, string> = {
  good: "var(--vital-good-text)",
  "needs-improvement": "var(--vital-needs-text)",
  poor: "var(--vital-poor-text)",
};

const ratingBadgeStyles: Record<WebVitalRating, { color: string; backgroundColor: string }> = {
  good: { color: "var(--vital-good-text)", backgroundColor: "color-mix(in srgb, var(--vital-good) 12%, transparent)" },
  "needs-improvement": { color: "var(--vital-needs-text)", backgroundColor: "color-mix(in srgb, var(--vital-needs) 14%, transparent)" },
  poor: { color: "var(--vital-poor-text)", backgroundColor: "color-mix(in srgb, var(--vital-poor) 12%, transparent)" },
};

const pageSize = 10;

function RatingDot({ rating, size = "sm" }: { rating: WebVitalRating | null; size?: "sm" | "md" }) {
  const cls = size === "md" ? "size-2" : "size-1.5";
  return (
    <span
      aria-hidden="true"
      className={`${cls} shrink-0 rounded-full`}
      style={{ backgroundColor: rating ? ratingColors[rating] : "var(--border)" }}
    />
  );
}

/** Share of good, needs-improvement and poor samples; widths follow the counts, the label carries the numbers. */
function RatingBar({ stat, heightClass = "h-1.5" }: { stat: WebVitalStat; heightClass?: string }) {
  const shares = ratingShares(stat);
  if (!shares) return <span className={`block ${heightClass} w-full rounded-full bg-muted-surface`} />;
  const label = m.vitals_distribution({ good: shares.good, needs: shares.needsImprovement, poor: shares.poor });
  const parts: [WebVitalRating, number][] = [
    ["good", stat.good],
    ["needs-improvement", stat.needsImprovement],
    ["poor", stat.poor],
  ];
  return (
    <span role="img" aria-label={label} title={label} className={`flex ${heightClass} w-full gap-0.5 overflow-hidden rounded-full bg-muted-surface`}>
      {parts.filter(([, count]) => count > 0).map(([rating, count]) => (
        <span key={rating} style={{ flex: `${count} 0 0`, minWidth: 3, backgroundColor: ratingColors[rating] }} />
      ))}
    </span>
  );
}

/** Clean radial Real Experience Score ring (Vercel Speed Insights / Sentry Web Vitals style). */
function HeroScoreRing({
  score,
  rating,
  size = "lg",
}: {
  score: number | null;
  rating: WebVitalRating | null;
  size?: "sm" | "lg";
}) {
  const dim = size === "lg" ? 116 : 64;
  const stroke = size === "lg" ? 7 : 5;
  const radius = (dim - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const dash = score === null ? 0 : (Math.max(0, Math.min(100, score)) / 100) * circumference;

  return (
    <div
      className="relative flex shrink-0 items-center justify-center"
      style={{ width: dim, height: dim }}
      title={m.vitals_score_tooltip()}
    >
      <svg viewBox={`0 0 ${dim} ${dim}`} className="h-full w-full" aria-hidden="true">
        <g transform={`rotate(-90 ${dim / 2} ${dim / 2})`}>
          <circle cx={dim / 2} cy={dim / 2} r={radius} fill="none" stroke="var(--border)" strokeWidth={stroke} />
          {score !== null && rating && (
            <circle
              cx={dim / 2}
              cy={dim / 2}
              r={radius}
              fill="none"
              stroke={ratingColors[rating]}
              strokeWidth={stroke}
              strokeLinecap="round"
              strokeDasharray={`${dash} ${circumference}`}
            />
          )}
        </g>
      </svg>
      <div className="absolute flex flex-col items-center justify-center text-center">
        <span className={`${size === "lg" ? "text-3xl leading-none" : "text-lg leading-none"} font-semibold tracking-tight tabular-nums text-foreground`}>
          {score === null ? "—" : score}
        </span>
        {size === "lg" && (
          <span className="mt-1 text-[11px] font-medium text-muted-foreground">
            {m.vitals_score_label()}
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * Shared TanStack Charts sample-volume chart shown when total samples exist for the
 * selected metric, but no single time bucket has yet reached `minSamples` for p75.
 */
function SampleActivityChart({
  points,
  minSamples,
  timezone,
  interval,
}: {
  points: readonly { date: string; samples: number }[];
  minSamples: number;
  timezone: string;
  interval: TimeRange["interval"];
}) {
  const locale = getLocale();
  const data = useMemo<VolumeChartPoint[]>(() => {
    const formatDate = (value: string) =>
      /^\d+$/.test(value)
        ? new Date(Number(value)).toLocaleTimeString(locale, { timeZone: timezone, hour: "2-digit", minute: "2-digit" })
        : interval === "month"
          ? value.slice(0, 7)
          : value.slice(5).replace("-", "/");
    return points.map((point) => {
      const label = formatDate(point.date);
      return {
        key: point.date,
        label,
        tooltipText: m.vitals_sample_bucket_label({ time: label, count: formatExactNumber(point.samples) }),
        value: point.samples,
      };
    });
  }, [points, locale, timezone, interval]);

  return (
    <div className="flex flex-1 flex-col justify-between px-5 pb-5 pt-4 sm:px-6">
      <p className="mb-3 text-xs text-muted-foreground">
        {m.vitals_sample_activity_title()} · {m.vitals_trend_note({ min: minSamples })}
      </p>
      <VolumeChart data={data} ariaLabel={m.vitals_sample_activity_title()} height={208} />
    </div>
  );
}

export function WebVitalsPage({
  site,
  selection,
  filters,
  onFilter,
  now,
}: {
  site: Site;
  selection: DateSelection;
  filters: DashboardFilter[];
  onFilter: (dimension: ReportDimension, value: string) => void;
  /** The report's cutoff; defaults to the moment the dates were selected. */
  now?: number;
}) {
  const client = useQueryClient();
  const [metric, setMetric] = useState<WebVitalName>("LCP");

  const { at, effective, range } = useMemo(() => {
    const at = now ?? Date.now();
    const effective = safeDateSelection(selection, at, site.timezone);
    return { at, effective, range: safeReportRange(effective, at, site.timezone) };
  }, [
    now,
    selection.period,
    selection.from,
    selection.to,
    selection.comparison,
    selection.compareFrom,
    selection.compareTo,
    selection.matchDayOfWeek,
    site.timezone,
  ]);

  const refreshWindow = reportRefreshWindow(effective, at, site.timezone);
  const vitalsContext = (tag: "current" | "previous", interval?: TimeRange["interval"]) =>
    hashKey([
      tag,
      site.teamId,
      site.id,
      site.timezone,
      refreshWindow,
      interval ?? null,
      filters,
      ...(tag === "previous"
        ? [effective.comparison ?? null, effective.compareFrom ?? null, effective.compareTo ?? null, !!effective.matchDayOfWeek]
        : []),
    ]);

  const cachedVitals = (context: string): WebVitalsReport | undefined => {
    const snapshot = client
      .getQueryCache()
      .findAll({ queryKey: ["web-vitals", site.teamId, site.id, site.timezone] })
      .filter((query) => query.state.status === "success" && query.state.data !== undefined && query.meta?.vitalsContext === context)
      .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)[0];
    return snapshot?.state.data as WebVitalsReport | undefined;
  };

  const report = (
    body: { start: number; end: number; interval?: TimeRange["interval"] },
    tag: "current" | "previous",
  ) => {
    const context = vitalsContext(tag, body.interval);
    return {
      queryKey: vitalsKey(site, body, filters),
      meta: { vitalsContext: context },
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      placeholderData: (): WebVitalsReport | undefined => cachedVitals(context),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api<WebVitalsReport>(`/api/sites/${site.id}/reports/web-vitals`, { ...body, filters }, undefined, signal),
    };
  };

  const current = useQuery(report({ start: range.start, end: range.end, interval: range.interval }, "current"));
  const compare = metricComparisonRange(effective, range, site.timezone);
  const comparing = !!effective.comparison && !!compare;
  const previous = useQuery({
    ...report({ start: compare?.start ?? 0, end: compare?.end ?? 1, interval: comparing ? range.interval : undefined }, "previous"),
    enabled: !!compare,
  });

  // Start the breakdown query in parallel with summary cards to avoid sequential waterfall.
  const dimensions = vitalDimensionsFor(site);
  const [chosenDimension, setChosenDimension] = useState<WebVitalDimension>("page");
  const dimension = dimensions.includes(chosenDimension) ? chosenDimension : dimensions[0];
  const [sorting, setSorting] = useState<SortingState>([{ id: "p75", desc: true }]);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const deferred = useDeferredValue(search);
  const order = vitalOrder(sorting);
  const ranking = vitalsRankingId(range, filters, { dimension: dimension ?? "page", metric, ...order, search: deferred });
  const [paged, setPaged] = useState(ranking);
  const offset = paged === ranking ? page * pageSize : 0;
  const data = current.data;
  const empty = !!data && data.metrics.every((stat) => stat.samples === 0);

  const breakdownContext = hashKey([
    site.teamId,
    site.id,
    site.timezone,
    refreshWindow,
    filters,
    dimension ?? "page",
    metric,
    order.sort,
    order.direction,
    deferred,
    offset,
  ]);

  const breakdownQuery = useQuery({
    queryKey: vitalsRankingKey(site, ranking, offset),
    enabled: !!dimension && !empty && !filtersSelectOtherEvents(filters),
    meta: { vitalsBreakdownContext: breakdownContext },
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    placeholderData: (rows: WebVitalsBreakdown | undefined, from: { queryKey: readonly unknown[] } | undefined) => {
      if (from?.queryKey[3] === ranking && rows !== undefined) return rows;
      const snapshot = client
        .getQueryCache()
        .findAll({ queryKey: ["web-vitals-breakdown", site.teamId, site.id] })
        .filter((query) => query.state.status === "success" && query.state.data !== undefined && query.meta?.vitalsBreakdownContext === breakdownContext)
        .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)[0];
      return snapshot?.state.data as WebVitalsBreakdown | undefined;
    },
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      api<WebVitalsBreakdown>(
        `/api/sites/${site.id}${webVitalCardPaths[dimension!]}`,
        { start: range.start, end: range.end, filters, metric, ...order, search: deferred, limit: pageSize, offset },
        undefined,
        signal,
      ),
  });

  const header = (
    <div>
      <h1 className="text-2xl font-semibold tracking-tight">{m.vitals_title()}</h1>
      <p className="mt-1 max-w-2xl text-sm leading-6 text-muted-foreground">{m.vitals_description()}</p>
    </div>
  );

  if (current.error) {
    return (
      <section className="space-y-5">
        {header}
        <ErrorState error={current.error} retry={() => void current.refetch()} />
      </section>
    );
  }
  if (!data) {
    return (
      <section className="space-y-5">
        {header}
        <Skeleton className="h-96 w-full rounded-md" />
        <Skeleton className="h-72 w-full rounded-md" />
      </section>
    );
  }

  const stats = new Map(data.metrics.map((stat) => [stat.metric, stat]));
  const selected = stats.get(metric)!;
  const before = compare ? previous.data : undefined;
  const beforeStats = new Map((before?.metrics ?? []).map((stat) => [stat.metric, stat]));
  const selectedPast = beforeStats.get(metric);
  const comparisonPeriod = compare
    ? `${new Date(compare.start).toLocaleString(getLocale(), { timeZone: site.timezone })} – ${new Date(compare.end).toLocaleString(getLocale(), { timeZone: site.timezone })} (${site.timezone})`
    : "";

  const chartRange =
    effective.period === "all" && data.series[0] && range.interval !== "hour" && range.interval !== "minute"
      ? { ...range, start: dayStart(data.series[0].date, site.timezone) }
      : range;

  const trend = vitalTrend(
    metric,
    site.timezone,
    { series: data.series, range: chartRange },
    comparing && before ? { series: before.series, range: { ...compare!, interval: range.interval } } : undefined,
  );
  const [good, poor] = WEB_VITAL_THRESHOLDS[metric];
  const shares = ratingShares(selected);
  const hasTrendPoints = trend.some((point) => point.visitors !== null || (comparing && point.comparison !== null));
  const composite = !empty ? overallPerformanceScore(data.metrics) : null;
  const cwv = !empty ? coreWebVitalsAssessment(data.metrics) : null;
  const publicDomain = site.publicAccess && site.publicSettings?.hideName ? undefined : site.domain;
  const isSelectedCore = coreWebVitals.includes(metric);
  const showSelectedChange = !!compare && selected.p75 !== null && (selectedPast?.p75 != null || previous.error);

  return (
    <section className="grid min-w-0 grid-cols-1 gap-6">
      {header}

      {empty ? (
        <Card className="gap-0 py-0">
          <EmptyState
            title={m.vitals_empty_title()}
            action={
              site.canEdit && !filters.length ? (
                <Button asChild variant="outline" iconLeft={<Code2 />}>
                  <Link to="/$domain/settings/$section" params={{ domain: siteRouteKey(site), section: "installation" }} search={{}}>
                    {m.vitals_enable()}
                  </Link>
                </Button>
              ) : undefined
            }
          >
            {filtersSelectOtherEvents(filters)
              ? m.vitals_empty_other_events()
              : filters.length
                ? m.vitals_empty_filtered()
                : m.vitals_empty_body()}
          </EmptyState>
        </Card>
      ) : (
        <>
          {/* Asymmetric Split Hero Card (Vercel Speed Insights × Sentry Web Vitals layout) */}
          <Card className="gap-0 overflow-hidden py-0">
            <div className="grid min-w-0 grid-cols-1 lg:grid-cols-[280px_minmax(0,1fr)]">
              {/* Left Rail: Real Experience Score + 5 Calm Metric Switcher Rows */}
              <div className="flex min-w-0 flex-col border-b border-border lg:border-b-0 lg:border-r">
                {/* Score Centerpiece */}
                <div className="flex items-center gap-4 border-b border-border px-5 py-4 lg:flex-col lg:justify-center lg:gap-3 lg:px-6 lg:py-6">
                  <div className="lg:hidden">
                    <HeroScoreRing score={composite?.score ?? null} rating={composite?.rating ?? null} size="sm" />
                  </div>
                  <div className="hidden lg:block">
                    <HeroScoreRing score={composite?.score ?? null} rating={composite?.rating ?? null} size="lg" />
                  </div>
                  <div className="min-w-0 space-y-0.5 lg:text-center">
                    <div className="text-xs font-medium text-foreground lg:hidden">{m.vitals_score_label()}</div>
                    {cwv && (
                      <div className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                        {cwv.status !== "collecting" && <RatingDot rating={cwv.status} />}
                        <span>
                          {cwv.status === "collecting"
                            ? m.vitals_cwv_collecting({ measured: cwv.measured })
                            : cwv.status === "good"
                              ? m.vitals_cwv_passed({ passed: cwv.passed, total: cwv.total })
                              : m.vitals_cwv_status({ passed: cwv.passed, total: cwv.total })}
                        </span>
                      </div>
                    )}
                  </div>
                </div>

                {/* 5 Metric Rows */}
                <div role="group" aria-label={m.vitals_title()} className="divide-y divide-border">
                  {webVitalNames.map((name) => {
                    const stat = stats.get(name)!;
                    const isSelected = metric === name;
                    return (
                      <button
                        key={name}
                        type="button"
                        aria-pressed={isSelected}
                        aria-label={m.vitals_show_metric({ metric: name, name: metricNames[name]() })}
                        title={metricNames[name]()}
                        onClick={() => setMetric(name)}
                        className={`relative flex w-full min-w-0 items-center justify-between gap-3 px-5 py-3 text-left transition-colors focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-ring ${
                          isSelected ? "bg-muted/50" : "hover:bg-muted-surface"
                        }`}
                      >
                        {isSelected && <span aria-hidden="true" className="absolute bottom-0 left-0 top-0 w-0.5 bg-primary" />}
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-2">
                            <RatingDot rating={stat.rating} size="md" />
                            <span className="text-sm font-semibold text-foreground">
                              {name}
                            </span>
                          </div>
                          <div
                            className="truncate pl-4 text-[11px] text-muted-foreground"
                            title={
                              stat.p75 === null && stat.samples
                                ? m.vitals_not_enough_detail({ count: formatExactNumber(stat.samples), min: data.minSamples })
                                : undefined
                            }
                          >
                            {stat.p75 === null && stat.samples
                              ? m.vitals_samples_of({ count: formatExactNumber(stat.samples), min: data.minSamples })
                              : metricNames[name]()}
                          </div>
                        </div>
                        <div className="shrink-0 text-right">
                          <div className="text-[15px] font-semibold tabular-nums text-foreground">
                            {formatVital(name, stat.p75)}
                          </div>
                          <div
                            className="text-[11px] text-muted-foreground"
                            style={stat.rating ? { color: ratingTextColors[stat.rating] } : undefined}
                          >
                            {stat.rating
                              ? ratingLabels[stat.rating]()
                              : stat.samples
                                ? m.vitals_not_enough()
                                : m.vitals_no_samples()}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Right Main Stage: Selected Metric Hero + Distribution + Chart */}
              <div className="flex min-w-0 flex-col">
                <div className="space-y-4 px-5 pb-5 pt-5 sm:px-6 sm:pt-6">
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2 text-xs text-muted-foreground">
                        <span className="font-semibold text-foreground">{metric}</span>
                        <span aria-hidden="true">·</span>
                        <span>{isSelectedCore ? m.vitals_core_tag() : m.vitals_load_tag()}</span>
                      </div>
                      <h2 className="text-lg font-semibold tracking-tight text-foreground">{metricNames[metric]()}</h2>
                      <p className="text-xs text-muted-foreground">
                        {m.vitals_thresholds({ good: formatVital(metric, good), poor: formatVital(metric, poor) })}
                      </p>
                    </div>

                    <div className="flex flex-col items-start gap-1 sm:items-end">
                      <div className="flex flex-wrap items-baseline gap-2.5">
                        <strong className="text-3xl leading-none font-semibold tracking-tight tabular-nums text-foreground">
                          {formatVital(metric, selected.p75)}
                        </strong>
                        {selected.rating && (
                          <span
                            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium"
                            style={ratingBadgeStyles[selected.rating]}
                          >
                            <RatingDot rating={selected.rating} />
                            {ratingLabels[selected.rating]()}
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2.5 text-xs text-muted-foreground">
                        {selected.p75 === null && selected.samples ? (
                          <span title={m.vitals_not_enough_detail({ count: formatExactNumber(selected.samples), min: data.minSamples })}>
                            {m.vitals_samples_of({ count: formatExactNumber(selected.samples), min: data.minSamples })}
                          </span>
                        ) : (
                          <span title={formatExactNumber(selected.samples)}>
                            {m.vitals_samples({ count: formatNumber(selected.samples) })}
                          </span>
                        )}
                        {showSelectedChange && (
                          <MetricChange
                            current={selected.p75}
                            previous={selectedPast?.p75}
                            reverse={false}
                            lowerIsBetter
                            description={
                              selectedPast?.p75 != null
                                ? m.metric_comparison_period({
                                    period: comparisonPeriod,
                                    value: formatVital(metric, selectedPast.p75),
                                  })
                                : m.metric_comparison_unavailable()
                            }
                          />
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Single Clean Experience Distribution Bar (shown only when p75 reached minSamples) */}
                  <div className="space-y-2 pt-1">
                    {selected.p75 !== null && shares ? (
                      <>
                        <RatingBar stat={selected} heightClass="h-2" />
                        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs tabular-nums text-muted-foreground">
                          <span className="sr-only">
                            {m.vitals_distribution({ good: shares.good, needs: shares.needsImprovement, poor: shares.poor })}
                          </span>
                          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                            <span className="inline-flex items-center gap-1.5">
                              <RatingDot rating="good" />
                              <span>{m.vitals_dist_good_count({ share: shares.good, count: formatNumber(selected.good) })}</span>
                            </span>
                            <span className="inline-flex items-center gap-1.5">
                              <RatingDot rating="needs-improvement" />
                              <span>{m.vitals_dist_needs_count({ share: shares.needsImprovement, count: formatNumber(selected.needsImprovement) })}</span>
                            </span>
                            <span className="inline-flex items-center gap-1.5">
                              <RatingDot rating="poor" />
                              <span>{m.vitals_dist_poor_count({ share: shares.poor, count: formatNumber(selected.poor) })}</span>
                            </span>
                          </div>
                        </div>
                      </>
                    ) : (
                      <span className="block h-2 w-full rounded-full bg-muted-surface" aria-hidden="true" />
                    )}
                  </div>
                </div>

                {/* Chart Stage */}
                <div className="flex flex-1 flex-col border-t border-border">
                  {hasTrendPoints ? (
                    <div className="pt-3">
                      <TrendChart
                        data={trend}
                        metric="visitors"
                        metricLabel={metric === "CLS" ? m.vitals_trend_plain({ metric }) : m.vitals_trend_ms({ metric })}
                        timezone={site.timezone}
                        interval={range.interval}
                        comparing={comparing && !!before}
                        formatValue={(value) => formatVital(metric, value)}
                        yFloor={vitalAxisFloor(metric)}
                        thresholds={[
                          { value: good, color: "var(--vital-good)" },
                          { value: poor, color: "var(--vital-poor)" },
                        ]}
                        showIsolated
                      />
                      <div className="space-y-1 px-5 pb-4 text-xs leading-5 text-muted-foreground sm:px-6">
                        <p>{m.vitals_trend_note({ min: data.minSamples })}</p>
                        {comparing && before && (
                          <p>
                            {m.compare_bc4b2d()}{" "}
                            {new Date(compare!.start).toLocaleDateString(getLocale(), { timeZone: site.timezone })}
                            {" – "}
                            {new Date(compare!.end - 1).toLocaleDateString(getLocale(), { timeZone: site.timezone })}
                            {" · "}
                            <span className="inline-block w-5 border-t border-dashed border-muted-foreground" />{" "}
                            {m.dashed_line_comparison_period_265314()}
                          </p>
                        )}
                        {compare && previous.error && <p role="status">{m.metric_comparison_unavailable()}</p>}
                      </div>
                    </div>
                  ) : selected.samples > 0 ? (
                    <>
                      <SampleActivityChart
                        points={trend}
                        minSamples={data.minSamples}
                        timezone={site.timezone}
                        interval={range.interval}
                      />
                      {compare && previous.error && (
                        <div className="px-5 pb-4 text-xs leading-5 text-muted-foreground sm:px-6">
                          <p role="status">{m.metric_comparison_unavailable()}</p>
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="flex flex-1 flex-col items-center justify-center gap-1 px-5 py-12 text-center text-xs text-muted-foreground sm:px-6">
                      <p className="text-sm font-medium text-foreground">{m.vitals_no_samples()}</p>
                      <p>{m.vitals_trend_note({ min: data.minSamples })}</p>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </Card>

          {/* Clean Breakdown Table Card (no clashing grey ranking bars) */}
          <VitalsBreakdown
            domain={publicDomain}
            dimensions={dimensions}
            dimension={dimension}
            onDimensionChange={setChosenDimension}
            sorting={sorting}
            onSortingChange={setSorting}
            search={search}
            deferred={deferred}
            onSearchChange={setSearch}
            offset={offset}
            onPageChange={(next) => {
              setPaged(ranking);
              setPage(next);
            }}
            query={breakdownQuery}
            metric={metric}
            minSamples={data.minSamples}
            onFilter={onFilter}
          />
        </>
      )}

      {/* Quiet Minimal Methodology Footer */}
      <div className="space-y-1.5 px-1 text-xs leading-5 text-muted-foreground">
        <p>{m.vitals_note_samples({ min: data.minSamples })}</p>
        <p>{m.vitals_note_browsers()}</p>
        <p>
          {m.vitals_note_imported()}{" "}
          <Link to="/docs/$" params={{ _splat: "guides/web-vitals" }} className="font-medium text-primary underline-offset-4 hover:underline">
            {m.vitals_docs_link()}
          </Link>
        </p>
      </div>
    </section>
  );
}

/** One metric ranked by page, device, browser or country. Clean modern table without clashing background bars. */
function VitalsBreakdown({
  domain,
  dimensions,
  dimension,
  onDimensionChange,
  sorting,
  onSortingChange,
  search,
  deferred,
  onSearchChange,
  offset,
  onPageChange,
  query,
  metric,
  minSamples,
  onFilter,
}: {
  domain?: string;
  dimensions: WebVitalDimension[];
  dimension: WebVitalDimension | undefined;
  onDimensionChange: (dimension: WebVitalDimension) => void;
  sorting: SortingState;
  onSortingChange: (sorting: SortingState | ((prev: SortingState) => SortingState)) => void;
  search: string;
  deferred: string;
  onSearchChange: (search: string) => void;
  offset: number;
  onPageChange: (next: number) => void;
  query: UseQueryResult<WebVitalsBreakdown, Error>;
  metric: WebVitalName;
  minSamples: number;
  onFilter: (dimension: ReportDimension, value: string) => void;
}) {
  if (!dimension) return null;
  const rows = query.data?.rows ?? [];
  const turn = onPageChange;
  const shown = offset / pageSize;

  return (
    <Card className="gap-0 overflow-hidden py-0">
      <div className="flex flex-col border-b border-border sm:flex-row sm:items-end sm:justify-between sm:gap-4 sm:px-6 sm:pt-3">
        <div className="min-w-0 flex-1 border-b border-border px-4 pt-3 sm:border-b-0 sm:px-0 sm:pt-0">
          <Tabs value={dimension} onValueChange={(value) => onDimensionChange(value as WebVitalDimension)} className="-mb-px min-w-0">
            <TabsList className="h-auto min-w-0 justify-start gap-5 overflow-x-auto rounded-none bg-transparent p-0 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {dimensions.map((id) => (
                <TabsTrigger key={id} value={id} className={reportTabClass}>
                  {dimensionLabel(id)}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>
        <div className="w-full px-4 py-2.5 sm:mb-2 sm:w-52 sm:p-0">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label={m.search_value_ae41bc({ p0: dimensionLabel(dimension) })}
              placeholder={m.search_value_8e2b14({ p0: dimensionLabel(dimension) })}
              className="h-8 pl-8 pr-7 text-xs"
              value={search}
              onChange={(event) => onSearchChange(event.target.value)}
            />
            {search && (
              <button
                type="button"
                aria-label={m.clear_search_ee32f2()}
                onClick={() => onSearchChange("")}
                className="absolute right-2 top-1/2 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground hover:bg-muted-surface hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            )}
          </div>
        </div>
      </div>

      <CardContent className="p-0">
        {query.error ? (
          <div className="px-4 sm:px-6">
            <ErrorState error={query.error} retry={() => void query.refetch()} />
          </div>
        ) : !query.data ? (
          <div className="p-4 sm:p-6">
            <Skeleton className="h-64 w-full" />
          </div>
        ) : (
          <div aria-busy={query.isFetching}>
            <DataTable
              manualSorting
              sorting={sorting}
              onSortingChange={onSortingChange}
              minWidth={540}
              label={m.vitals_breakdown_label({ metric, dimension: dimensionLabel(dimension) })}
              empty={deferred ? m.vitals_breakdown_no_match() : m.vitals_breakdown_empty()}
              data={rows}
              columns={[
                {
                  id: "name",
                  accessorKey: "name",
                  enableSorting: false,
                  header: dimensionLabel(dimension),
                  cell: ({ row }) => {
                    const name = row.original.name;
                    const label = displayName(name, dimension);
                    const brand = brandTarget(dimension, name);
                    const href = dimension === "page" && name ? reportPageUrl(domain, name) : undefined;
                    return (
                      <div className="group flex w-full min-w-0 items-center gap-1.5 pl-1">
                        <button
                          type="button"
                          title={label}
                          aria-label={m.vitals_filter_row({ value: label })}
                          disabled={!name}
                          onClick={() => onFilter(dimension, name)}
                          className={`flex min-w-0 flex-1 items-center gap-2 text-left transition-colors hover:text-primary focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none ${
                            dimension === "page" ? "font-mono text-xs" : "text-sm"
                          }`}
                        >
                          {brand ? (
                            <BrandIcon kind={brand.kind} name={brand.name} />
                          ) : dimension === "country" && /^[A-Z]{2}$/.test(name) ? (
                            <span aria-hidden="true" className="inline-flex size-4 shrink-0 items-center justify-center">
                              {String.fromCodePoint(...[...name].map((c) => 127397 + c.charCodeAt(0)))}
                            </span>
                          ) : null}
                          <span className="truncate">{label}</span>
                        </button>
                        {href && (
                          <a
                            href={href}
                            target="_blank"
                            rel="noopener noreferrer"
                            referrerPolicy="no-referrer"
                            aria-label={m.open_value_in_a_new_4da423({ p0: label })}
                            title={m.open_in_a_new_tab_79c5e0()}
                            className="report-page-link inline-flex size-7 shrink-0 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:text-primary focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-primary group-hover:opacity-100"
                          >
                            <ExternalLink className="size-3.5" aria-hidden="true" />
                          </a>
                        )}
                      </div>
                    );
                  },
                },
                {
                  id: "p75",
                  accessorKey: "p75",
                  sortDescFirst: true,
                  header: `${metric} ${m.vitals_col_p75()}`,
                  size: 152,
                  cell: ({ row }) => {
                    const stat = row.original;
                    if (!stat.rating) {
                      return (
                        <span
                          className="whitespace-nowrap text-xs text-muted-foreground"
                          title={m.vitals_not_enough_detail({ count: formatExactNumber(stat.samples), min: minSamples })}
                        >
                          {m.vitals_not_enough()} ({formatExactNumber(stat.samples)}/{minSamples})
                        </span>
                      );
                    }
                    return (
                      <div className="inline-flex items-center justify-end gap-2">
                        <span className="text-sm font-medium tabular-nums text-foreground">
                          {formatVital(metric, stat.p75)}
                        </span>
                        <span
                          className="inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium"
                          style={{ color: ratingTextColors[stat.rating] }}
                        >
                          <RatingDot rating={stat.rating} />
                          {ratingLabels[stat.rating]()}
                        </span>
                      </div>
                    );
                  },
                },
                {
                  id: "ratings",
                  enableSorting: false,
                  header: m.vitals_col_distribution(),
                  size: 148,
                  cell: ({ row }) => {
                    const shares = samplesMissing(row.original.samples, minSamples) ? null : ratingShares(row.original);
                    return shares ? (
                      <div className="ml-auto w-28 space-y-1">
                        <RatingBar stat={row.original} heightClass="h-1.5" />
                        <div className="whitespace-nowrap text-right text-[11px] tabular-nums text-muted-foreground">
                          {m.vitals_good_share({ share: shares.good })}
                        </div>
                      </div>
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    );
                  },
                },
                {
                  id: "samples",
                  accessorKey: "samples",
                  sortDescFirst: true,
                  header: m.vitals_col_samples(),
                  size: 84,
                  cell: ({ row }) => (
                    <span className="pr-1 text-sm tabular-nums text-muted-foreground" title={formatExactNumber(row.original.samples)}>
                      {formatNumber(row.original.samples)}
                    </span>
                  ),
                },
              ]}
            />
            {query.data.total > pageSize && (
              <div className="flex items-center justify-between border-t border-border px-4 py-3 text-xs text-muted-foreground sm:px-6">
                <span>
                  {m.total_76e547()} {formatNumber(query.data.total)} {m.items_page_6c7d68()} {shown + 1} {m.label_d24d3c()}
                </span>
                <div className="flex gap-1.5">
                  <Button
                    variant="ghost"
                    size="icon-32"
                    aria-label={m.previous_c9b9ae()}
                    disabled={!shown || query.isFetching}
                    onClick={() => turn(shown - 1)}
                  >
                    <ChevronLeft />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-32"
                    aria-label={m.next_8a8542()}
                    disabled={!query.data.hasMore || query.isFetching}
                    onClick={() => turn(shown + 1)}
                  >
                    <ChevronRight />
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
