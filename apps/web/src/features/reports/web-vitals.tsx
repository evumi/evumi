import { useDeferredValue, useMemo, useState, type CSSProperties } from "react";
import { hashKey, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import {
  WEB_VITAL_THRESHOLDS,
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
import { EmptyState, ErrorState, TrendChart, formatExactNumber, formatNumber } from "@evumi/ui";
import { DataTable, type SortingState } from "@evumi/data-table";
import { Button } from "@evumi/ui/components/button";
import { Card, CardContent } from "@evumi/ui/components/card";
import { Input } from "@evumi/ui/components/input";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@evumi/ui/components/tabs";
import { ChevronLeft, ChevronRight, Code2, Search } from "lucide-react";
import { api } from "../../lib/api";
import { metricComparisonRange } from "../../lib/metric-comparison";
import { reportRefreshWindow } from "../../lib/report-query";
import { dayStart, safeDateSelection, safeReportRange, type DateSelection, type TimeRange } from "../../lib/report-range";
import {
  filtersSelectOtherEvents, formatVital, ratingShares, samplesMissing, vitalAxisFloor, vitalDimensionsFor, vitalOrder, vitalTrend,
  vitalsKey, vitalsRankingId, vitalsRankingKey,
} from "../../lib/web-vitals";
import { BrandIcon } from "./brand-icon";
import { MetricChange } from "./metric-change";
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
/**
 * Good and poor are the two poles and "needs improvement" is the neutral midpoint, all theme
 * tokens. Amber next to red is not told apart reliably, and every mark has its label beside it.
 */
const ratingColors: Record<WebVitalRating, string> = {
  good: "var(--success)",
  "needs-improvement": "var(--views-other)",
  poor: "var(--destructive)",
};
const pageSize = 10;

function RatingDot({ rating }: { rating: WebVitalRating }) {
  return <span aria-hidden="true" className="size-2 shrink-0 rounded-full" style={{ backgroundColor: ratingColors[rating] }} />;
}

/** Share of good, needs-improvement and poor samples; widths follow the counts, the label carries the numbers. */
function RatingBar({ stat }: { stat: WebVitalStat }) {
  const shares = ratingShares(stat);
  if (!shares) return <span className="block h-1.5 w-full" />;
  const label = m.vitals_distribution({ good: shares.good, needs: shares.needsImprovement, poor: shares.poor });
  const parts: [WebVitalRating, number][] = [["good", stat.good], ["needs-improvement", stat.needsImprovement], ["poor", stat.poor]];
  return (
    <span role="img" aria-label={label} title={label} className="flex h-1.5 w-full gap-0.5 overflow-hidden rounded-full">
      {parts.filter(([, count]) => count > 0).map(([rating, count]) => (
        <span key={rating} className="min-w-0.5" style={{ flex: `${count} 0 0`, backgroundColor: ratingColors[rating] }} />
      ))}
    </span>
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
  // A stable cutoff per selection, like the other detail pages: the range does not move while reading.
  const { at, effective, range } = useMemo(() => {
    const at = now ?? Date.now(), effective = safeDateSelection(selection, at, site.timezone);
    return { at, effective, range: safeReportRange(effective, at, site.timezone) };
  }, [now, selection.period, selection.from, selection.to, selection.comparison, selection.compareFrom, selection.compareTo, selection.matchDayOfWeek, site.timezone]);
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
  // Keep a previous successful snapshot only across cutoff refreshes of the exact same
  // site, timezone, calendar selection, interval and filters — never across other selections.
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
      queryFn: ({ signal }: { signal: AbortSignal }) => api<WebVitalsReport>(`/api/sites/${site.id}/reports/web-vitals`, { ...body, filters }, undefined, signal),
    };
  };
  const current = useQuery(report({ start: range.start, end: range.end, interval: range.interval }, "current"));
  // Tiles always compare with the previous period; the dashed curve needs Compare in the date menu.
  const compare = metricComparisonRange(effective, range, site.timezone);
  const comparing = !!effective.comparison && !!compare;
  const previous = useQuery({
    ...report({ start: compare?.start ?? 0, end: compare?.end ?? 1, interval: comparing ? range.interval : undefined }, "previous"),
    enabled: !!compare,
  });

  // Start the breakdown query in parallel with the summary cards so opening Web Vitals
  // never pays a sequential second RTT waiting for /reports/web-vitals to finish first.
  const dimensions = vitalDimensionsFor(site);
  const [chosenDimension, setChosenDimension] = useState<WebVitalDimension>("page");
  const dimension = dimensions.includes(chosenDimension) ? chosenDimension : dimensions[0];
  const [sorting, setSorting] = useState<SortingState>([{ id: "p75", desc: true }]);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const deferred = useDeferredValue(search), order = vitalOrder(sorting);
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
    // Turning a page keeps rows on screen; a cutoff refresh keeps the matching ranking snapshot.
    placeholderData: (rows: WebVitalsBreakdown | undefined, from: { queryKey: readonly unknown[] } | undefined) => {
      if (from?.queryKey[3] === ranking && rows !== undefined) return rows;
      const snapshot = client
        .getQueryCache()
        .findAll({ queryKey: ["web-vitals-breakdown", site.teamId, site.id] })
        .filter((query) => query.state.status === "success" && query.state.data !== undefined && query.meta?.vitalsBreakdownContext === breakdownContext)
        .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)[0];
      return snapshot?.state.data as WebVitalsBreakdown | undefined;
    },
    // Each ranking is its own resource; the path, not the body, names the dimension.
    queryFn: ({ signal }: { signal: AbortSignal }) => api<WebVitalsBreakdown>(`/api/sites/${site.id}${webVitalCardPaths[dimension!]}`, {
      start: range.start, end: range.end, filters, metric, ...order, search: deferred, limit: pageSize, offset,
    }, undefined, signal),
  });

  const header = (
    <div>
      <h1 className="text-2xl font-semibold">{m.vitals_title()}</h1>
      <p className="mt-1 max-w-3xl text-sm leading-6 text-muted-foreground">{m.vitals_description()}</p>
    </div>
  );
  if (current.error) return <section className="space-y-5">{header}<ErrorState error={current.error} retry={() => void current.refetch()} /></section>;
  if (!data) return <section className="space-y-5">{header}<Skeleton className="h-96 w-full" /></section>;

  const stats = new Map(data.metrics.map((stat) => [stat.metric, stat]));
  const selected = stats.get(metric)!;
  const before = compare ? previous.data : undefined;
  const beforeStats = new Map((before?.metrics ?? []).map((stat) => [stat.metric, stat]));
  const comparisonPeriod = compare
    ? `${new Date(compare.start).toLocaleString(getLocale(), { timeZone: site.timezone })} – ${new Date(compare.end).toLocaleString(getLocale(), { timeZone: site.timezone })} (${site.timezone})`
    : "";
  // "All time" starts at the first bucket that has samples, not in 1970.
  const chartRange = effective.period === "all" && data.series[0] && range.interval !== "hour" && range.interval !== "minute"
    ? { ...range, start: dayStart(data.series[0].date, site.timezone) }
    : range;
  const trend = vitalTrend(metric, site.timezone, { series: data.series, range: chartRange },
    comparing && before ? { series: before.series, range: { ...compare!, interval: range.interval } } : undefined);
  const [good, poor] = WEB_VITAL_THRESHOLDS[metric];
  const shares = ratingShares(selected);

  return (
    <section className="grid min-w-0 grid-cols-1 gap-6">
      {header}
      {empty ? (
        <EmptyState
          title={m.vitals_empty_title()}
          action={site.canEdit && !filters.length ? (
            <Button asChild variant="outline" iconLeft={<Code2 />}>
              <Link to="/$domain/settings/$section" params={{ domain: siteRouteKey(site), section: "installation" }} search={{}}>{m.vitals_enable()}</Link>
            </Button>
          ) : undefined}
        >
          {filtersSelectOtherEvents(filters) ? m.vitals_empty_other_events() : filters.length ? m.vitals_empty_filtered() : m.vitals_empty_body()}
        </EmptyState>
      ) : (
        <>
          <Card className="gap-0 overflow-hidden py-0">
            <div className="flex min-w-0 overflow-x-auto overscroll-x-contain px-2 pt-2 pb-3">
              {webVitalNames.map((name, i) => {
                const stat = stats.get(name)!, past = beforeStats.get(name);
                return (
                  <div key={name} className={`${i > 0 ? "border-l" : ""} min-w-[10.5rem] flex-1 border-border px-2`}>
                    <Button
                      variant="ghost"
                      aria-pressed={metric === name}
                      aria-label={m.vitals_show_metric({ metric: name, name: metricNames[name]() })}
                      title={metricNames[name]()}
                      className={`h-auto w-full min-w-0 flex-col items-start gap-1 rounded-md px-2 py-2 ${metric === name ? "bg-muted" : ""}`}
                      onClick={() => setMetric(name)}
                    >
                      <span className="whitespace-nowrap text-xs font-medium text-muted-foreground">{name}</span>
                      <span className="flex w-full items-baseline gap-2 whitespace-nowrap">
                        <strong className="text-xl leading-7 font-semibold tabular-nums sm:text-2xl">{formatVital(name, stat.p75)}</strong>
                        {compare && stat.p75 !== null && (
                          <MetricChange
                            current={stat.p75}
                            previous={past?.p75}
                            reverse={false}
                            lowerIsBetter
                            description={past
                              ? m.metric_comparison_period({ period: comparisonPeriod, value: past.p75 === null ? m.vitals_not_enough() : formatVital(name, past.p75) })
                              : previous.error ? m.metric_comparison_unavailable() : m.loading_21bd73()}
                          />
                        )}
                      </span>
                      <span className="flex items-center gap-1.5 whitespace-nowrap text-xs font-normal text-muted-foreground">
                        {stat.rating ? <><RatingDot rating={stat.rating} />{ratingLabels[stat.rating]()}</> : stat.samples ? m.vitals_not_enough() : m.vitals_no_samples()}
                      </span>
                      {stat.p75 === null ? <span className="block h-1.5 w-full" /> : <RatingBar stat={stat} />}
                      {stat.p75 === null && stat.samples ? (
                        <span className="whitespace-nowrap text-xs font-normal tabular-nums text-muted-foreground" title={m.vitals_not_enough_detail({ count: formatExactNumber(stat.samples), min: data.minSamples })}>
                          {m.vitals_samples_of({ count: formatExactNumber(stat.samples), min: data.minSamples })}
                        </span>
                      ) : (
                        <span className="whitespace-nowrap text-xs font-normal tabular-nums text-muted-foreground" title={formatExactNumber(stat.samples)}>
                          {m.vitals_samples({ count: formatNumber(stat.samples) })}
                        </span>
                      )}
                    </Button>
                  </div>
                );
              })}
            </div>
            <p className="px-4 pb-1 text-xs leading-5 text-muted-foreground sm:px-7">
              <span className="font-medium text-foreground">{metricNames[metric]()}</span>
              {" · "}{m.vitals_thresholds({ good: formatVital(metric, good), poor: formatVital(metric, poor) })}
              {selected.p75 !== null && shares && <>{" · "}{m.vitals_distribution({ good: shares.good, needs: shares.needsImprovement, poor: shares.poor })}</>}
            </p>
            <TrendChart
              data={trend}
              metric="visitors"
              metricLabel={metric === "CLS" ? m.vitals_trend_plain({ metric }) : m.vitals_trend_ms({ metric })}
              timezone={site.timezone}
              interval={range.interval}
              comparing={comparing && !!before}
              formatValue={(value) => formatVital(metric, value)}
              yFloor={vitalAxisFloor(metric)}
              showIsolated
            />
            <div className="space-y-1 px-5 pb-4 text-xs leading-5 text-muted-foreground">
              <p>{m.vitals_trend_note({ min: data.minSamples })}</p>
              {comparing && before && (
                <p>
                  {m.compare_bc4b2d()}{" "}
                  {new Date(compare!.start).toLocaleDateString(getLocale(), { timeZone: site.timezone })}{" – "}
                  {new Date(compare!.end - 1).toLocaleDateString(getLocale(), { timeZone: site.timezone })}{" · "}
                  <span className="inline-block w-5 border-t border-dashed border-muted-foreground" />{" "}
                  {m.dashed_line_comparison_period_265314()}
                </p>
              )}
              {compare && previous.error && <p role="status">{m.metric_comparison_unavailable()}</p>}
            </div>
          </Card>
          <VitalsBreakdown
            dimensions={dimensions}
            dimension={dimension}
            onDimensionChange={setChosenDimension}
            sorting={sorting}
            onSortingChange={setSorting}
            search={search}
            deferred={deferred}
            onSearchChange={setSearch}
            offset={offset}
            onPageChange={(next) => { setPaged(ranking); setPage(next); }}
            query={breakdownQuery}
            metric={metric}
            minSamples={data.minSamples}
            onFilter={onFilter}
          />
        </>
      )}
      <div className="space-y-1.5 px-1 text-xs leading-5 text-muted-foreground">
        <p>{m.vitals_note_samples({ min: data.minSamples })}</p>
        <p>{m.vitals_note_browsers()}</p>
        <p>{m.vitals_note_imported()}</p>
        <p>
          <Link to="/docs/$" params={{ _splat: "guides/web-vitals" }} className="font-medium text-primary underline-offset-4 hover:underline">
            {m.vitals_docs_link()}
          </Link>
        </p>
      </div>
    </section>
  );
}

/** One metric ranked by a dimension. Sorting, search and paging run on the server; rows filter the dashboard. */
function VitalsBreakdown({
  dimensions, dimension, onDimensionChange, sorting, onSortingChange, search, deferred, onSearchChange, offset, onPageChange, query, metric, minSamples, onFilter,
}: {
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
  const largest = Math.max(1, ...rows.map((row) => row.samples));
  const turn = onPageChange;
  const shown = offset / pageSize;
  return (
    <Card className="gap-0 py-0">
      <CardContent className="px-4 py-4 sm:px-5">
        <Tabs value={dimension} onValueChange={(value) => onDimensionChange(value as WebVitalDimension)}>
          <div className="mb-3 flex items-start gap-2 border-b border-border">
            <TabsList className="h-auto min-w-0 flex-1 justify-start gap-5 overflow-x-auto rounded-none bg-transparent p-0">
              {dimensions.map((id) => <TabsTrigger key={id} value={id} className={reportTabClass}>{dimensionLabel(id)}</TabsTrigger>)}
            </TabsList>
          </div>
        </Tabs>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm font-medium">{m.vitals_breakdown_label({ metric, dimension: dimensionLabel(dimension) })}</p>
          <div className="relative w-full sm:w-64">
            <Search className="absolute left-3 top-2.5 size-4 text-muted-foreground" />
            <Input
              aria-label={m.search_value_ae41bc({ p0: dimensionLabel(dimension) })}
              placeholder={m.search_value_8e2b14({ p0: dimensionLabel(dimension) })}
              className="h-9 pl-9"
              value={search}
              onChange={(event) => onSearchChange(event.target.value)}
            />
          </div>
        </div>
        {query.error ? (
          <ErrorState error={query.error} retry={() => void query.refetch()} />
        ) : !query.data ? (
          <Skeleton className="h-64 w-full" />
        ) : (
          <div aria-busy={query.isFetching}>
            <DataTable
              ranking
              manualSorting
              sorting={sorting}
              onSortingChange={onSortingChange}
              minWidth={600}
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
                    const name = row.original.name, label = displayName(name, dimension), brand = brandTarget(dimension, name);
                    return (
                      <div className="report-bar flex w-full items-center" style={{ "--share": `${(100 * row.original.samples) / largest}%` } as CSSProperties}>
                        <Button
                          variant="ghost"
                          title={label}
                          aria-label={m.vitals_filter_row({ value: label })}
                          disabled={!name}
                          className="report-filter h-full min-w-0 flex-1 justify-start gap-2 rounded-sm px-0 font-normal hover:underline"
                          onClick={() => onFilter(dimension, name)}
                        >
                          {brand ? <BrandIcon kind={brand.kind} name={brand.name} />
                            : dimension === "country" && /^[A-Z]{2}$/.test(name)
                              ? <span aria-hidden="true" className="inline-flex w-[18px] shrink-0 items-center justify-center">{String.fromCodePoint(...[...name].map((c) => 127397 + c.charCodeAt(0)))}</span>
                              : null}
                          <span className="truncate">{label}</span>
                        </Button>
                      </div>
                    );
                  },
                },
                {
                  id: "p75",
                  accessorKey: "p75",
                  sortDescFirst: true,
                  header: m.vitals_col_p75(),
                  size: 170,
                  cell: ({ row }) => {
                    const stat = row.original;
                    return (
                      <div className="py-0.5">
                        <div className="tabular-nums">{formatVital(metric, stat.p75)}</div>
                        <div className="flex items-center justify-end gap-1.5 whitespace-nowrap text-xs text-muted-foreground"
                          title={stat.rating ? undefined : m.vitals_not_enough_detail({ count: formatExactNumber(stat.samples), min: minSamples })}>
                          {stat.rating ? <><RatingDot rating={stat.rating} />{ratingLabels[stat.rating]()}</> : m.vitals_not_enough()}
                        </div>
                      </div>
                    );
                  },
                },
                {
                  id: "ratings",
                  enableSorting: false,
                  header: m.vitals_col_distribution(),
                  size: 150,
                  cell: ({ row }) => {
                    const shares = samplesMissing(row.original.samples, minSamples) ? null : ratingShares(row.original);
                    return shares ? (
                      <div className="ml-auto w-28 space-y-1">
                        <RatingBar stat={row.original} />
                        <div className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">{m.vitals_good_share({ share: shares.good })}</div>
                      </div>
                    ) : <span className="text-muted-foreground">—</span>;
                  },
                },
                {
                  id: "samples",
                  accessorKey: "samples",
                  sortDescFirst: true,
                  header: m.vitals_col_samples(),
                  size: 100,
                  cell: ({ row }) => <span title={formatExactNumber(row.original.samples)}>{formatNumber(row.original.samples)}</span>,
                },
              ]}
            />
            {query.data.total > pageSize && (
              <div className="mt-2 flex items-center justify-between border-t border-border pt-3 text-xs text-muted-foreground">
                <span>{m.total_76e547()} {formatNumber(query.data.total)} {m.items_page_6c7d68()} {shown + 1} {m.label_d24d3c()}</span>
                <div className="flex gap-2">
                  <Button variant="ghost" size="icon-32" aria-label={m.previous_c9b9ae()} disabled={!shown || query.isFetching} onClick={() => turn(shown - 1)}><ChevronLeft /></Button>
                  <Button variant="ghost" size="icon-32" aria-label={m.next_8a8542()} disabled={!query.data.hasMore || query.isFetching} onClick={() => turn(shown + 1)}><ChevronRight /></Button>
                </div>
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
