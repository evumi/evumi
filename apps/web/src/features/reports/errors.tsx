import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { hashKey, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import {
  ERROR_DETAIL_ROWS, errorIssueOrigins, siteRouteKey,
  type DashboardFilter, type ErrorBreakdownDimension, type ErrorIssue, type ErrorIssueDetail, type ErrorOccurrence, type ErrorSort, type ErrorsReport, type ReportDimension, type Site,
} from "@evumi/shared";
import { EmptyState, ErrorState, VolumeChart, formatExactNumber, formatNumber, type VolumeChartPoint } from "@evumi/ui";
import { type SortingState } from "@evumi/data-table";
import { Button } from "@evumi/ui/components/button";
import { Card, CardContent } from "@evumi/ui/components/card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@evumi/ui/components/dialog";
import { Input } from "@evumi/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@evumi/ui/components/select";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@evumi/ui/components/tabs";
import {
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  FileCode2,
  GitCompareArrows,
  Layers,
  Search,
  X,
} from "lucide-react";
import { api } from "../../lib/api";
import {
  bucketEnd,
  bucketStart,
  errorIssueKey,
  errorOrder,
  errorsKey,
  filtersSelectOtherEvents,
  formatBucketAxisLabel,
  formatBucketTime,
  formatOccurrencePayload,
  formatRelativeTime,
  formatStackDocument,
  isUnhandledSource,
  parseStoredFrame,
  shortFingerprint,
  sparklinePoints,
} from "../../lib/errors";
import { copyText as copyToClipboard } from "../../lib/feedback";
import { reportRefreshWindow } from "../../lib/report-query";
import { safeDateSelection, safeReportRange, type DateSelection } from "../../lib/report-range";
import { Timeline } from "../details/detail-page";
import { BrandIcon } from "./brand-icon";
import { ErrorCodeViewer, ErrorDiffViewer } from "./error-code-viewer";
import { reportTabClass } from "./report-panel";
import { brandTarget } from "./report-rows";

const pageSize = 10;

const ESCAPE_BLOCKED_INPUT_SELECTOR = "input,textarea,select,[contenteditable],[aria-expanded=true]";
const OPEN_OVERLAY_SELECTOR =
  "[role=dialog],[role=alertdialog],[role=menu],[role=listbox],[data-radix-popper-content-wrapper]";

const sortOptions: { id: ErrorSort; label: () => string }[] = [
  { id: "occurrences", label: () => m.errors_sort_occurrences() },
  { id: "visitors", label: () => m.errors_sort_visitors() },
  { id: "lastSeen", label: () => m.errors_sort_last_seen() },
  { id: "firstSeen", label: () => m.errors_sort_first_seen() },
];

const originLabels: Record<string, () => string> = {
  own: () => m.errors_origin_own(),
  "third-party": () => m.errors_origin_third_party(),
  inline: () => m.errors_origin_inline(),
  unknown: () => m.errors_origin_unknown(),
};

const sourceLabels: Record<string, () => string> = {
  manual: () => m.errors_source_manual(),
  boundary: () => m.errors_source_boundary(),
  window: () => m.errors_source_window(),
  promise: () => m.errors_source_promise(),
  native: () => m.errors_source_native(),
};

const breakdownLabels: Record<ErrorBreakdownDimension, () => string> = {
  page: () => m.errors_breakdown_page(),
  browser: () => m.errors_breakdown_browser(),
  os: () => m.errors_breakdown_os(),
  device: () => m.errors_breakdown_device(),
  release: () => m.errors_breakdown_release(),
};

const breakdownFilter: Partial<Record<ErrorBreakdownDimension, ReportDimension>> = {
  page: "page",
  browser: "browser",
  os: "os",
  device: "device",
};

const distributionPalette = [
  "var(--views-1)",
  "var(--views-2)",
  "var(--views-3)",
  "var(--views-4)",
  "var(--views-other)",
];

const label = (map: Record<string, () => string>, key: string) => (map[key] ?? (() => key))();

function issueSeverityDotColor(origin: string, unhandled: boolean): string {
  if (origin === "own" && unhandled) return "var(--vital-poor)";
  if (origin === "own") return "var(--primary)";
  if (origin === "third-party" || origin === "inline") return "var(--vital-needs)";
  return "var(--muted-foreground)";
}

/** Crisp TanStack Charts area + line volume chart matching Evumi's Overview and Web Vitals aesthetic. */
function VolumeTrendChart({
  trend,
  range,
  buckets,
  timezone,
  compact = false,
}: {
  trend: number[];
  range: { start: number; end: number };
  buckets: number;
  timezone: string;
  compact?: boolean;
}) {
  const locale = getLocale();
  const points = useMemo<VolumeChartPoint[]>(
    () =>
      trend.map((value, i) => {
        const start = bucketStart(range, buckets, i);
        const end = bucketEnd(range, buckets, i);
        const axisStr = formatBucketAxisLabel(start, range, timezone, locale);
        const startStr = formatBucketTime(start, range, timezone, locale, buckets);
        const endStr = formatBucketTime(end, range, timezone, locale, buckets);
        return {
          key: String(i),
          label: axisStr,
          tooltipText: m.errors_histogram_bucket({ time: `${startStr} – ${endStr}`, count: formatExactNumber(value) }),
          value,
        };
      }),
    [trend, range.start, range.end, buckets, timezone, locale],
  );

  const total = trend.reduce((sum, value) => sum + value, 0);
  const maxVal = Math.max(0, ...trend);
  const peakIdx = trend.indexOf(maxVal);
  const summaryText = total > 0
    ? m.errors_trend_label({
        count: formatExactNumber(total),
        date: new Date(bucketStart(range, buckets, Math.max(0, peakIdx))).toLocaleDateString(locale, { timeZone: timezone }),
      })
    : m.errors_histogram_empty();

  return (
    <div className="min-w-0">
      {!compact && (
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-muted-foreground">
          <span>{m.errors_histogram_title()}</span>
          <span className="tabular-nums">{summaryText}</span>
        </div>
      )}
      <VolumeChart data={points} ariaLabel={summaryText} compact={compact} />
    </div>
  );
}

/** Refined area + line mini sparkline for each issue row (consistent with Evumi's chart language, never barcode sticks). */
function IssueSparkline({
  trend,
  range,
  buckets,
  timezone,
  className = "h-6 w-24 shrink-0 overflow-visible",
}: {
  trend: number[];
  range: { start: number; end: number };
  buckets: number;
  timezone: string;
  className?: string;
}) {
  const locale = getLocale();
  const total = trend.reduce((sum, value) => sum + value, 0);
  const max = Math.max(1, ...trend);
  const peak = trend.indexOf(Math.max(...trend));
  const text = m.errors_trend_label({
    count: formatExactNumber(total),
    date: new Date(bucketStart(range, buckets, Math.max(0, peak))).toLocaleDateString(locale, { timeZone: timezone }),
  });

  const width = 104;
  const height = 24;
  const linePts = sparklinePoints(trend, width, height);
  const areaPts = linePts ? `0,${height - 1} ${linePts} ${width},${height - 1}` : "";
  const activeIndexes = trend.reduce<number[]>((acc, v, i) => (v > 0 ? [...acc, i] : acc), []);
  const singleIdx = activeIndexes.length === 1 ? activeIndexes[0]! : null;
  const step = trend.length > 1 ? width / (trend.length - 1) : 0;

  return (
    <svg
      role="img"
      aria-label={text}
      viewBox={`0 0 ${width} ${height}`}
      className={className}
    >
      <title>{text}</title>
      <line x1={0} y1={height - 1} x2={width} y2={height - 1} stroke="var(--border)" strokeWidth="1" />
      {areaPts && total > 0 && (
        <polygon points={areaPts} fill="var(--views-1)" fillOpacity="0.12" />
      )}
      {linePts && (
        <polyline
          fill="none"
          stroke={total > 0 ? "var(--views-1)" : "var(--border)"}
          strokeWidth="1.5"
          strokeLinejoin="round"
          strokeLinecap="round"
          points={linePts}
        />
      )}
      {singleIdx !== null && (
        <circle
          cx={singleIdx * step}
          cy={height - 1 - (trend[singleIdx]! / max) * (height - 2)}
          r="2.5"
          fill="var(--views-1)"
        />
      )}
    </svg>
  );
}

export function ErrorsPage({
  site,
  selection,
  filters,
  onFilter,
  now,
  issue: controlledIssue,
  onOpenIssue,
}: {
  site: Site;
  selection: DateSelection;
  filters: DashboardFilter[];
  onFilter?: (dimension: ReportDimension, value: string) => void;
  now?: number;
  issue?: string;
  onOpenIssue?: (fingerprint: string | null) => void;
}) {
  const [sorting, setSorting] = useState<SortingState>([{ id: "occurrences", desc: true }]);
  const [search, setSearch] = useState("");
  const [release, setRelease] = useState("");
  const [origin, setOrigin] = useState("");
  const [page, setPage] = useState(0);
  const [localOpen, setLocalOpen] = useState<string | null>(null);
  const open = onOpenIssue ? (controlledIssue ?? null) : localOpen;
  const setOpen = (fingerprint: string | null) => {
    if (onOpenIssue) {
      onOpenIssue(fingerprint);
    } else {
      setLocalOpen(fingerprint);
      if (fingerprint && typeof window !== "undefined") window.scrollTo({ top: 0 });
    }
  };

  const scopeSignature = JSON.stringify([
    site.id,
    selection.period,
    selection.from,
    selection.to,
    selection.comparison,
    selection.compareFrom,
    selection.compareTo,
    selection.matchDayOfWeek,
    filters,
  ]);
  const [prevScope, setPrevScope] = useState(scopeSignature);
  if (prevScope !== scopeSignature) {
    setPrevScope(scopeSignature);
    if (page !== 0) setPage(0);
  }
  const effectivePage = prevScope !== scopeSignature ? 0 : page;

  const client = useQueryClient();
  const deferred = useDeferredValue(search);
  const order = errorOrder(sorting);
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

  const options = { ...order, search: deferred, release, origin, limit: pageSize, offset: effectivePage * pageSize };
  const queryKey = errorsKey(site, range, filters, options);
  const refreshWindow = reportRefreshWindow(effective, at, site.timezone);
  const errorsContext = hashKey([
    site.teamId,
    site.id,
    site.timezone,
    refreshWindow,
    filters,
    options.sort,
    options.direction,
    options.search,
    options.release,
    options.origin,
    options.limit,
    options.offset,
  ]);

  const query = useQuery({
    queryKey,
    enabled: !open,
    meta: { errorsContext },
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    placeholderData: (previousData: ErrorsReport | undefined, previousQuery) => {
      const prev = previousQuery?.queryKey;
      if (prev && prev.length >= 7 && JSON.stringify(prev.slice(0, 7)) === JSON.stringify(queryKey.slice(0, 7)) && previousData !== undefined) {
        return previousData;
      }
      const snapshot = client
        .getQueryCache()
        .findAll({ queryKey: ["errors", site.teamId, site.id, site.timezone] })
        .filter((entry) => entry.state.status === "success" && entry.state.data !== undefined && entry.meta?.errorsContext === errorsContext)
        .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)[0];
      return snapshot?.state.data as ErrorsReport | undefined;
    },
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      api<ErrorsReport>(`/api/sites/${site.id}/reports/errors`, { start: range.start, end: range.end, filters, ...options }, undefined, signal),
  });

  if (open) {
    return (
      <IssueDetailView
        site={site}
        range={range}
        refreshWindow={refreshWindow}
        filters={filters}
        fingerprint={open}
        now={at}
        onBack={() => setOpen(null)}
        onFilter={onFilter}
        onFilterRelease={(rel) => {
          setRelease(rel);
          setPage(0);
          setOpen(null);
        }}
      />
    );
  }

  const header = (
    <div>
      <h1 className="text-2xl font-semibold tracking-tight">{m.errors_title()}</h1>
      <p className="mt-1 max-w-2xl text-sm leading-6 text-muted-foreground">{m.errors_description()}</p>
    </div>
  );

  const data = query.data;
  if (query.error && !data) {
    return (
      <section className="space-y-5">
        {header}
        <ErrorState error={query.error} retry={() => void query.refetch()} />
      </section>
    );
  }
  if (!data) {
    return (
      <section className="space-y-5">
        {header}
        <Skeleton className="h-52 w-full rounded-md" />
        <Skeleton className="h-80 w-full rounded-md" />
      </section>
    );
  }

  const locale = getLocale();
  const reset = (change: () => void) => {
    change();
    setPage(0);
  };
  const toggleSort = (id: "occurrences" | "visitors" | "lastSeen" | "firstSeen") => {
    reset(() =>
      setSorting((prev) =>
        prev[0]?.id === id ? [{ id, desc: !prev[0]!.desc }] : [{ id, desc: true }],
      ),
    );
  };

  const nothing = data.summary.occurrences === 0 && data.total === 0 && !deferred && !release && !origin;
  const noise = data.summary.noise.extension + data.summary.noise.opaque;
  const hasLocalFilters = Boolean(search || release || origin);
  const shown = effectivePage + 1;
  const avgPerVisitor = data.summary.visitors > 0 ? (data.summary.occurrences / data.summary.visitors).toFixed(1) : null;
  const showReleaseFilter = data.releases.length > 0 || Boolean(release);

  return (
    <section className="grid min-w-0 grid-cols-1 gap-6">
      {header}

      {nothing && !noise ? (
        <Card className="gap-0 py-0">
          <EmptyState
            title={m.errors_empty_title()}
            action={
              site.canEdit && !filters.length ? (
                <Button asChild variant="outline" iconLeft={<Code2 />}>
                  <Link to="/$domain/settings/$section" params={{ domain: siteRouteKey(site), section: "installation" }} search={{}}>
                    {m.errors_enable()}
                  </Link>
                </Button>
              ) : undefined
            }
          >
            {filtersSelectOtherEvents(filters)
              ? m.errors_empty_other_events()
              : filters.length
                ? m.errors_empty_filtered()
                : m.errors_empty_body()}
          </EmptyState>
        </Card>
      ) : (
        <>
          {/* Asymmetric Overview Card: Compact Left Summary + Clean TanStack Charts Area/Line Trend */}
          <Card className="gap-0 overflow-hidden py-0">
            <div className="grid min-w-0 grid-cols-1 lg:grid-cols-[280px_minmax(0,1fr)]">
              <div className="flex min-w-0 flex-col justify-between gap-5 border-b border-border px-5 py-5 lg:border-b-0 lg:border-r lg:px-6">
                <div>
                  <div className="text-xs font-medium text-muted-foreground">{m.errors_kpi_occurrences()}</div>
                  <div className="mt-1.5 flex items-baseline gap-2.5">
                    <strong
                      className="text-3xl leading-none font-semibold tracking-tight tabular-nums text-foreground"
                      title={formatExactNumber(data.summary.occurrences)}
                    >
                      {formatNumber(data.summary.occurrences)}
                    </strong>
                    {avgPerVisitor && (
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {m.errors_per_visitor({ avg: avgPerVisitor })}
                      </span>
                    )}
                  </div>
                </div>

                <dl className="grid grid-cols-2 gap-4 border-t border-border pt-4">
                  <div className="min-w-0">
                    <dt className="truncate text-xs text-muted-foreground">{m.errors_kpi_visitors()}</dt>
                    <dd
                      className="mt-1 text-lg leading-6 font-semibold tabular-nums text-foreground"
                      title={formatExactNumber(data.summary.visitors)}
                    >
                      {formatNumber(data.summary.visitors)}
                    </dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="truncate text-xs text-muted-foreground">{m.errors_kpi_issues()}</dt>
                    <dd className="mt-1 flex items-baseline gap-1.5">
                      <span
                        className="text-lg leading-6 font-semibold tabular-nums text-foreground"
                        title={formatExactNumber(data.summary.issues)}
                      >
                        {formatNumber(data.summary.issues)}
                      </span>
                      {data.releases.length > 0 && (
                        <span className="truncate text-[11px] tabular-nums text-muted-foreground">
                          · {m.errors_releases_count({ count: formatNumber(data.releases.length) })}
                        </span>
                      )}
                    </dd>
                  </div>
                </dl>
              </div>

              <div className="min-w-0 px-4 py-4 sm:px-6 sm:py-5">
                <VolumeTrendChart trend={data.summary.trend} range={range} buckets={data.trendBuckets} timezone={site.timezone} />
              </div>
            </div>

            {noise > 0 && (
              <p
                className="border-t border-border px-5 py-2.5 text-xs leading-5 text-muted-foreground sm:px-6"
                title={m.errors_noise_detail({ extension: data.summary.noise.extension, opaque: data.summary.noise.opaque })}
              >
                {m.errors_noise({ count: formatExactNumber(noise) })}
              </p>
            )}
          </Card>

          {/* Clean Sentry Issue Stream Card: Underline Origin Tabs + Inline Search/Release + Breathable Stream */}
          <Card className="gap-0 overflow-hidden py-0">
            <div className="flex flex-col border-b border-border sm:flex-row sm:items-end sm:justify-between sm:gap-4 sm:px-6 sm:pt-3">
              <div className="min-w-0 flex-1 border-b border-border px-4 pt-3 sm:border-b-0 sm:px-0 sm:pt-0">
                <Tabs
                  value={origin || "__all"}
                  onValueChange={(value) => reset(() => setOrigin(value === "__all" ? "" : value))}
                  className="-mb-px min-w-0"
                >
                  <TabsList className="h-auto min-w-0 justify-start gap-5 overflow-x-auto rounded-none bg-transparent p-0 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                    <TabsTrigger value="__all" className={reportTabClass}>
                      {m.errors_origin_all()}
                    </TabsTrigger>
                    {errorIssueOrigins.map((value) => (
                      <TabsTrigger key={value} value={value} className={reportTabClass}>
                        {label(originLabels, value)}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </Tabs>
              </div>

              <div className="flex w-full flex-wrap items-center gap-2 px-4 py-2.5 sm:mb-2 sm:w-auto sm:p-0">
                <div className="relative w-full sm:w-52 sm:flex-none">
                  <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    aria-label={m.errors_search_label()}
                    placeholder={m.errors_search_placeholder()}
                    className="h-8 pl-8 pr-7 text-xs"
                    value={search}
                    onChange={(event) => reset(() => setSearch(event.target.value))}
                  />
                  {search && (
                    <button
                      type="button"
                      aria-label={m.clear_search_ee32f2()}
                      onClick={() => reset(() => setSearch(""))}
                      className="absolute right-2 top-1/2 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground hover:bg-muted-surface hover:text-foreground"
                    >
                      <X className="size-3" />
                    </button>
                  )}
                </div>
                {showReleaseFilter && (
                  <div className="min-w-0 flex-1 sm:flex-none">
                    <Select value={release || "__all"} onValueChange={(value) => reset(() => setRelease(value === "__all" ? "" : value))}>
                      <SelectTrigger aria-label={m.errors_release_label()} className="h-8 w-full text-xs sm:w-36">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__all">{m.errors_release_all()}</SelectItem>
                        {[...new Set([...(release ? [release] : []), ...data.releases])].map((value) => (
                          <SelectItem key={value} value={value}>{value}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
                <div className="min-w-0 flex-1 md:hidden">
                  <Select
                    value={order.sort}
                    onValueChange={(value) => reset(() => setSorting([{ id: value, desc: true }]))}
                  >
                    <SelectTrigger aria-label={m.errors_sort_label()} className="h-8 w-full text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {sortOptions.map((item) => (
                        <SelectItem key={item.id} value={item.id}>{item.label()}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </div>

            {query.error ? (
              <div className="px-4 sm:px-6">
                <ErrorState error={query.error} retry={() => void query.refetch()} />
              </div>
            ) : (
              <div aria-busy={query.isFetching}>
                {/* Desktop Column Header (single source of truth for sorting on desktop) */}
                <div className="hidden items-center gap-4 border-b border-border bg-muted/40 px-6 py-2.5 text-xs font-medium text-muted-foreground md:grid md:grid-cols-[minmax(0,1fr)_116px_88px_72px_124px]">
                  <span>{m.errors_col_issue()}</span>
                  <span className="text-right">{m.errors_col_trend()}</span>
                  <button
                    type="button"
                    aria-pressed={order.sort === "occurrences"}
                    onClick={() => toggleSort("occurrences")}
                    className="inline-flex items-center justify-end gap-1 hover:text-foreground"
                  >
                    {m.errors_col_occurrences()}
                    {order.sort === "occurrences" && <span aria-hidden="true">{order.direction === "asc" ? "↑" : "↓"}</span>}
                  </button>
                  <button
                    type="button"
                    aria-pressed={order.sort === "visitors"}
                    onClick={() => toggleSort("visitors")}
                    className="inline-flex items-center justify-end gap-1 hover:text-foreground"
                  >
                    {m.errors_col_visitors()}
                    {order.sort === "visitors" && <span aria-hidden="true">{order.direction === "asc" ? "↑" : "↓"}</span>}
                  </button>
                  <button
                    type="button"
                    aria-pressed={order.sort === "lastSeen"}
                    onClick={() => toggleSort("lastSeen")}
                    className="inline-flex items-center justify-end gap-1 hover:text-foreground"
                  >
                    {m.errors_col_last_seen()}
                    {order.sort === "lastSeen" && <span aria-hidden="true">{order.direction === "asc" ? "↑" : "↓"}</span>}
                  </button>
                </div>

                {data.issues.length === 0 ? (
                  <div className="flex min-h-40 flex-col items-center justify-center gap-2.5 px-6 py-10 text-center">
                    <p className="text-sm text-muted-foreground">
                      {deferred || release || origin ? m.errors_no_match() : m.errors_empty_body()}
                    </p>
                    {hasLocalFilters && (
                      <Button
                        variant="outline"
                        size="32"
                        onClick={() => reset(() => { setSearch(""); setRelease(""); setOrigin(""); })}
                      >
                        {m.errors_clear_filters()}
                      </Button>
                    )}
                  </div>
                ) : (
                  <ul role="list" aria-label={m.errors_title()} className="divide-y divide-border">
                    {data.issues.map((issue) => (
                      <IssueRow
                        key={issue.fingerprint}
                        issue={issue}
                        range={range}
                        buckets={data.trendBuckets}
                        timezone={site.timezone}
                        locale={locale}
                        now={at}
                        onOpen={() => setOpen(issue.fingerprint)}
                      />
                    ))}
                  </ul>
                )}

                {data.total > pageSize && (
                  <div className="flex items-center justify-between border-t border-border px-4 py-3 text-xs text-muted-foreground sm:px-6">
                    <span>
                      {m.total_76e547()} {formatNumber(data.total)} {m.items_page_6c7d68()} {shown} {m.label_d24d3c()}
                    </span>
                    <div className="flex gap-1.5">
                      <Button
                        variant="ghost"
                        size="icon-32"
                        aria-label={m.previous_c9b9ae()}
                        disabled={!effectivePage || query.isFetching}
                        onClick={() => setPage(effectivePage - 1)}
                      >
                        <ChevronLeft />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-32"
                        aria-label={m.next_8a8542()}
                        disabled={!data.hasMore || query.isFetching}
                        onClick={() => setPage(effectivePage + 1)}
                      >
                        <ChevronRight />
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </Card>
        </>
      )}

      {/* Quiet Minimal Footer Note (no redundant card box) */}
      <div className="space-y-1.5 px-1 text-xs leading-5 text-muted-foreground">
        <p>{m.errors_note_range()}</p>
        <p>
          {m.errors_note_caps()}{" "}
          <Link
            to="/docs/$"
            params={{ _splat: "guides/error-tracking" }}
            className="font-medium text-primary underline-offset-4 hover:underline"
          >
            {m.errors_docs_link()}
          </Link>
        </p>
      </div>
    </section>
  );
}

/** Calm, high-clarity Sentry issue row: zero pill confetti, strictly bounded so messages never collide with columns. */
function IssueRow({
  issue,
  range,
  buckets,
  timezone,
  locale,
  now,
  onOpen,
}: {
  issue: ErrorIssue;
  range: { start: number; end: number };
  buckets: number;
  timezone: string;
  locale: string;
  now: number;
  onOpen: () => void;
}) {
  const unhandled = isUnhandledSource(issue.source);
  const frame = issue.culprit ? parseStoredFrame(issue.culprit) : null;
  const culpritText = frame
    ? `${frame.fn ? `${frame.fn} · ` : ""}${frame.fileName}${frame.line ? `:${frame.line}` : ""}`
    : issue.pathname || "";
  const exactFirst = new Date(issue.firstSeen).toLocaleString(locale, { timeZone: timezone, dateStyle: "medium", timeStyle: "short" });
  const exactLast = new Date(issue.lastSeen).toLocaleString(locale, { timeZone: timezone, dateStyle: "medium", timeStyle: "short" });
  const relativeLast = formatRelativeTime(issue.lastSeen, now, locale, timezone);
  const compactLast = new Date(issue.lastSeen).toLocaleString(locale, {
    timeZone: timezone,
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

  return (
    <li className="min-w-0">
      <button
        type="button"
        onClick={onOpen}
        className="group grid w-full min-w-0 grid-cols-1 gap-2 px-4 py-3 text-left transition-colors hover:bg-muted-surface focus-visible:outline-2 focus-visible:outline-ring md:grid-cols-[minmax(0,1fr)_116px_88px_72px_124px] md:items-center md:gap-4 md:px-6"
      >
        {/* Col 1: Issue Type, Culprit, Message, Quiet Typographic Metadata */}
        <div className="min-w-0 space-y-1">
          <div className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden="true"
              className="size-2 shrink-0 rounded-full"
              style={{ backgroundColor: issueSeverityDotColor(issue.origin, unhandled) }}
            />
            <span className="shrink-0 text-sm font-semibold text-foreground transition-colors group-hover:text-primary">
              {issue.type}
            </span>
            {culpritText && (
              <span className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={issue.culprit || issue.pathname}>
                {culpritText}
              </span>
            )}
          </div>

          <p className="truncate pl-4 text-xs leading-5 text-foreground" title={issue.message || undefined}>
            {issue.message || m.errors_no_message()}
          </p>

          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-4 text-[11px] text-muted-foreground">
            <span className="font-mono text-muted-foreground">{shortFingerprint(issue.fingerprint)}</span>
            {issue.source && (
              <>
                <span aria-hidden="true">·</span>
                <span
                  className={unhandled ? "font-medium" : "text-muted-foreground"}
                  style={unhandled ? { color: "var(--vital-poor-text)" } : undefined}
                >
                  {unhandled ? m.errors_unhandled_badge() : m.errors_handled_badge()}
                </span>
              </>
            )}
            <span aria-hidden="true">·</span>
            <span>{label(originLabels, issue.origin)}</span>
            {issue.release && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono text-foreground">{issue.release}</span>
              </>
            )}
            {issue.pathname && frame && (
              <>
                <span aria-hidden="true">·</span>
                <span className="max-w-48 truncate font-mono" title={issue.pathname}>
                  {issue.pathname}
                </span>
              </>
            )}
          </div>
        </div>

        {/* Col 2: Crisp mini area+line sparkline (desktop) */}
        <div className="hidden justify-end md:flex">
          <IssueSparkline trend={issue.trend} range={range} buckets={buckets} timezone={timezone} />
        </div>

        {/* Col 3: Occurrences (desktop) */}
        <div className="hidden text-right text-sm font-semibold tabular-nums text-foreground md:block" title={formatExactNumber(issue.occurrences)}>
          {formatNumber(issue.occurrences)}
        </div>

        {/* Col 4: Affected visitors (desktop) */}
        <div className="hidden text-right text-sm tabular-nums text-muted-foreground md:block" title={formatExactNumber(issue.visitors)}>
          {formatNumber(issue.visitors)}
        </div>

        {/* Col 5: Last Seen + First/Last tooltip (desktop) */}
        <div
          className="hidden flex-col items-end text-right md:flex"
          title={`${m.errors_col_last_seen()}: ${exactLast}\n${m.errors_col_first_seen()}: ${exactFirst}`}
        >
          <span className="whitespace-nowrap text-xs font-medium text-foreground">{relativeLast}</span>
          <span className="whitespace-nowrap text-[11px] tabular-nums text-muted-foreground">{compactLast}</span>
        </div>

        {/* Mobile compact metrics footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 pl-4 pt-1 text-[11px] md:hidden">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums text-muted-foreground">
            <span>
              <strong className="font-semibold text-foreground">{formatNumber(issue.occurrences)}</strong> {m.errors_col_occurrences()}
            </span>
            <span aria-hidden="true">·</span>
            <span>
              <strong className="font-medium text-foreground">{formatNumber(issue.visitors)}</strong> {m.errors_col_visitors()}
            </span>
            <span aria-hidden="true">·</span>
            <span>{relativeLast}</span>
          </div>
          <IssueSparkline
            trend={issue.trend}
            range={range}
            buckets={buckets}
            timezone={timezone}
            className="h-5 w-20 shrink-0 overflow-visible"
          />
        </div>
      </button>
    </li>
  );
}

/**
 * Full-width Sentry-inspired Issue Detail workspace with:
 * - Event stepper across recent occurrences
 * - Clickable Sentry tag pills & sidebar distributions
 * - Structured call stack + `@pierre/diffs` `<File>` / `<MultiFileDiff>` backed by `@pierre/highlights`
 */
function IssueDetailView({
  site,
  range,
  refreshWindow,
  filters,
  fingerprint,
  now,
  onBack,
  onFilter,
  onFilterRelease,
}: {
  site: Site;
  range: { start: number; end: number };
  refreshWindow: string;
  filters: DashboardFilter[];
  fingerprint: string;
  now: number;
  onBack: () => void;
  onFilter?: (dimension: ReportDimension, value: string) => void;
  onFilterRelease: (release: string) => void;
}) {
  const locale = getLocale();
  const client = useQueryClient();
  const [eventIdx, setEventIdx] = useState(0);
  const [inspectTab, setInspectTab] = useState<"stack" | "event" | "diff">("stack");
  const [stackMode, setStackMode] = useState<"structured" | "raw">("structured");
  const [diffStyle, setDiffStyle] = useState<"unified" | "split">("unified");
  const [diffBaseIdx, setDiffBaseIdx] = useState(1);
  const [diffTargetIdx, setDiffTargetIdx] = useState(0);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [session, setSession] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const filterKey = JSON.stringify(filters);
  useEffect(() => {
    setEventIdx(0);
    setDiffTargetIdx(0);
    setDiffBaseIdx(1);
    setSession(null);
  }, [fingerprint, range.start, range.end, filterKey]);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || session) {
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      if (
        (target instanceof HTMLElement && target.isContentEditable) ||
        target?.closest(ESCAPE_BLOCKED_INPUT_SELECTOR) ||
        document.querySelector(OPEN_OVERLAY_SELECTOR)
      ) {
        return;
      }
      onBack();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onBack, session]);

  const detailContext = hashKey([site.teamId, site.id, site.timezone, refreshWindow, filters, fingerprint]);
  const query = useQuery({
    queryKey: errorIssueKey(site, range, filters, fingerprint),
    meta: { detailContext },
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    placeholderData: () => {
      const snapshot = client
        .getQueryCache()
        .findAll({ queryKey: ["error-issue", site.teamId, site.id, site.timezone] })
        .filter((entry) => entry.state.status === "success" && entry.state.data !== undefined && entry.meta?.detailContext === detailContext)
        .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)[0];
      return snapshot?.state.data as ErrorIssueDetail | undefined;
    },
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      api<ErrorIssueDetail>(`/api/sites/${site.id}/reports/errors/issue`, { start: range.start, end: range.end, filters, fingerprint }, undefined, signal),
  });

  const handleCopy = (key: string, text: string) => {
    void copyToClipboard(text, m.errors_copied()).then(() => {
      setCopiedKey(key);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 1600);
    }).catch(() => {});
  };

  const detail = query.data;
  const issue = detail?.issue;
  const recent = detail?.recent ?? [];
  const safeIdx = recent.length ? Math.min(eventIdx, recent.length - 1) : 0;
  const activeOccurrence: ErrorOccurrence | undefined = recent[safeIdx];
  const activeFrames = activeOccurrence?.frames?.length ? activeOccurrence.frames : safeIdx === 0 ? (detail?.frames ?? []) : [];

  const stackDoc = useMemo(
    () => (issue ? formatStackDocument(issue, activeOccurrence, activeFrames) : ""),
    [issue, activeOccurrence, activeFrames],
  );
  const payloadJson = useMemo(
    () => (issue ? formatOccurrencePayload(issue, activeOccurrence, activeFrames, site.timezone) : ""),
    [issue, activeOccurrence, activeFrames, site.timezone],
  );

  const safeBaseIdx = recent.length > 1 ? Math.min(diffBaseIdx, recent.length - 1) : 0;
  const safeTargetIdx = recent.length > 1 ? Math.min(diffTargetIdx, recent.length - 1) : 0;
  const diffOldFile = useMemo(() => {
    if (!issue || recent.length < 2) return null;
    const occ = recent[safeBaseIdx];
    const frames = occ?.frames?.length ? occ.frames : safeBaseIdx === 0 ? (detail?.frames ?? []) : [];
    return {
      name: `event-${safeBaseIdx + 1}.json`,
      contents: formatOccurrencePayload(issue, occ, frames, site.timezone),
      lang: "json" as const,
    };
  }, [issue, recent, safeBaseIdx, detail?.frames, site.timezone]);

  const diffNewFile = useMemo(() => {
    if (!issue || recent.length < 2) return null;
    const occ = recent[safeTargetIdx];
    const frames = occ?.frames?.length ? occ.frames : safeTargetIdx === 0 ? (detail?.frames ?? []) : [];
    return {
      name: `event-${safeTargetIdx + 1}.json`,
      contents: formatOccurrencePayload(issue, occ, frames, site.timezone),
      lang: "json" as const,
    };
  }, [issue, recent, safeTargetIdx, detail?.frames, site.timezone]);

  const formatOccOption = (occ: ErrorOccurrence, index: number) => {
    const time = new Date(occ.at).toLocaleString(locale, { timeZone: site.timezone, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
    return `#${index + 1} · ${time} · ${occ.pathname || "/"} (${occ.browser || m.errors_unset()})`;
  };

  return (
    <section className="grid min-w-0 grid-cols-1 gap-5">
      {/* Top Breadcrumb & Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Button variant="ghost" size="36" iconLeft={<ArrowLeft />} className="-ml-2" onClick={onBack}>
            {m.errors_back_to_issues()}
          </Button>
          <span className="text-muted-foreground">/</span>
          <span className="truncate font-mono text-xs text-muted-foreground">{shortFingerprint(fingerprint)}</span>
        </div>
        {issue && (
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="32" iconLeft={copiedKey === "fp" ? <Check /> : <Copy />} onClick={() => handleCopy("fp", issue.fingerprint)}>
              {copiedKey === "fp" ? m.errors_copied() : m.errors_copy_fingerprint()}
            </Button>
            <Button variant="outline" size="32" iconLeft={copiedKey === "json" ? <Check /> : <FileCode2 />} onClick={() => handleCopy("json", payloadJson)}>
              {copiedKey === "json" ? m.errors_copied() : m.errors_copy_event()}
            </Button>
          </div>
        )}
      </div>

      {query.error ? (
        <ErrorState error={query.error} retry={() => void query.refetch()} />
      ) : !detail ? (
        <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_312px]">
          <div className="space-y-5">
            <Skeleton className="h-40 w-full rounded-md" />
            <Skeleton className="h-72 w-full rounded-md" />
          </div>
          <Skeleton className="h-96 w-full rounded-md" />
        </div>
      ) : !issue ? (
        <Card className="gap-0 py-0">
          <CardContent className="py-12 text-center text-sm text-muted-foreground">
            {m.errors_issue_not_found()}
          </CardContent>
        </Card>
      ) : (
        <div className="grid min-w-0 grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_312px]">
          {/* Left Main Debugging Column */}
          <div className="min-w-0 space-y-5">
            {/* Issue Header + Event Stepper Card */}
            <Card className="gap-0 overflow-hidden py-0">
              <div className="space-y-3 px-4 py-4 sm:px-6 sm:py-5">
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                  <h1 className="text-xl font-semibold tracking-tight text-foreground">{issue.type}</h1>
                  {(activeOccurrence?.source || issue.source) && (
                    <span
                      className="text-xs font-medium text-muted-foreground"
                      style={isUnhandledSource(activeOccurrence?.source || issue.source) ? { color: "var(--vital-poor-text)" } : undefined}
                    >
                      · {isUnhandledSource(activeOccurrence?.source || issue.source) ? m.errors_unhandled_badge() : m.errors_handled_badge()}
                    </span>
                  )}
                  <span className="text-xs text-muted-foreground">
                    · {label(originLabels, issue.origin)}
                  </span>
                  {(activeOccurrence?.release || issue.release) && (
                    <span className="font-mono text-xs text-muted-foreground">
                      · {activeOccurrence?.release || issue.release}
                    </span>
                  )}
                </div>

                <div className="rounded-md bg-muted-surface px-3.5 py-2.5 font-mono text-xs leading-6 text-foreground break-words">
                  {activeOccurrence?.message || issue.message || m.errors_no_message()}
                </div>
              </div>

              {/* Event Stepper Bar */}
              {recent.length > 0 && activeOccurrence && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/40 px-4 py-2.5 sm:px-6">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                    <span className="font-medium text-foreground tabular-nums">
                      {m.errors_event_index({ current: safeIdx + 1, total: recent.length })}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">
                      {new Date(activeOccurrence.at).toLocaleString(locale, { timeZone: site.timezone, dateStyle: "medium", timeStyle: "medium" })}
                    </span>
                    {activeOccurrence.pathname && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="max-w-48 truncate font-mono text-foreground" title={activeOccurrence.pathname}>
                          {activeOccurrence.pathname}
                        </span>
                      </>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {activeOccurrence.sessionId && (
                      <Button variant="outline" size="32" onClick={() => setSession(activeOccurrence.sessionId)}>
                        {m.errors_view_session()}
                      </Button>
                    )}
                    {recent.length > 1 && (
                      <div className="flex items-center gap-1">
                        <Button
                          variant="outline"
                          size="32"
                          disabled={safeIdx >= recent.length - 1}
                          onClick={() => setEventIdx(Math.min(recent.length - 1, safeIdx + 1))}
                          iconLeft={<ChevronLeft />}
                        >
                          {m.errors_event_older()}
                        </Button>
                        <Button
                          variant="outline"
                          size="32"
                          disabled={safeIdx <= 0}
                          onClick={() => setEventIdx(Math.max(0, safeIdx - 1))}
                          iconRight={<ChevronRight />}
                        >
                          {m.errors_event_newer()}
                        </Button>
                        {safeIdx > 0 && (
                          <Button variant="ghost" size="32" onClick={() => setEventIdx(0)}>
                            {m.errors_event_latest()}
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </Card>

            {/* Sentry-style Tags Strip */}
            {activeOccurrence && (
              <Card className="gap-0 py-0">
                <CardContent className="px-4 py-4 sm:px-6">
                  <h2 className="mb-3 text-xs font-medium text-muted-foreground">{m.errors_tags_title()}</h2>
                  <div className="flex flex-wrap gap-2">
                    <TagPill
                      label={m.errors_breakdown_page()}
                      value={activeOccurrence.pathname || m.errors_unset()}
                      mono
                      onClick={onFilter && activeOccurrence.pathname ? () => onFilter("page", activeOccurrence.pathname) : undefined}
                    />
                    <TagPill
                      label={m.errors_breakdown_browser()}
                      value={activeOccurrence.browser || m.errors_unset()}
                      icon={activeOccurrence.browser ? <BrandIcon kind="browser" name={activeOccurrence.browser} /> : undefined}
                      onClick={onFilter && activeOccurrence.browser ? () => onFilter("browser", activeOccurrence.browser) : undefined}
                    />
                    <TagPill
                      label={m.errors_breakdown_os()}
                      value={activeOccurrence.os || m.errors_unset()}
                      icon={activeOccurrence.os ? <BrandIcon kind="os" name={activeOccurrence.os} /> : undefined}
                      onClick={onFilter && activeOccurrence.os ? () => onFilter("os", activeOccurrence.os) : undefined}
                    />
                    <TagPill
                      label={m.errors_breakdown_device()}
                      value={activeOccurrence.device || m.errors_unset()}
                      icon={activeOccurrence.device ? <BrandIcon kind="device" name={activeOccurrence.device} /> : undefined}
                      onClick={onFilter && activeOccurrence.device ? () => onFilter("device", activeOccurrence.device) : undefined}
                    />
                    <TagPill
                      label={m.errors_tag_source()}
                      value={activeOccurrence.source ? label(sourceLabels, activeOccurrence.source) : m.errors_unset()}
                    />
                    <TagPill
                      label={m.errors_tag_origin()}
                      value={label(originLabels, issue.origin)}
                    />
                    {(activeOccurrence.release || issue.release) && (
                      <TagPill
                        label={m.errors_breakdown_release()}
                        value={activeOccurrence.release || issue.release}
                        mono
                        onClick={() => onFilterRelease(activeOccurrence.release || issue.release)}
                      />
                    )}
                    <TagPill label={m.errors_tag_fingerprint()} value={issue.fingerprint} mono />
                  </div>
                </CardContent>
              </Card>
            )}

            {/* Stack Trace, Event Payload & Diff Inspector powered by @pierre/diffs + @pierre/highlights */}
            <Card className="gap-0 overflow-hidden py-0">
              <div className="border-b border-border px-4 pt-3 sm:px-6">
                <Tabs value={inspectTab} onValueChange={(val) => setInspectTab(val as typeof inspectTab)} className="-mb-px">
                  <TabsList className="h-auto w-full min-w-0 justify-start gap-5 overflow-x-auto rounded-none bg-transparent p-0 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                    <TabsTrigger value="stack" className={reportTabClass}>
                      <span className="inline-flex items-center gap-1.5">
                        <Layers className="size-3.5" aria-hidden="true" />
                        {m.errors_tab_stack()}
                        {activeFrames.length > 0 && (
                          <span className="text-[11px] tabular-nums text-muted-foreground">{activeFrames.length}</span>
                        )}
                      </span>
                    </TabsTrigger>
                    <TabsTrigger value="event" className={reportTabClass}>
                      <span className="inline-flex items-center gap-1.5">
                        <FileCode2 className="size-3.5" aria-hidden="true" />
                        {m.errors_tab_event()}
                      </span>
                    </TabsTrigger>
                    <TabsTrigger value="diff" className={reportTabClass}>
                      <span className="inline-flex items-center gap-1.5">
                        <GitCompareArrows className="size-3.5" aria-hidden="true" />
                        {m.errors_tab_diff()}
                        {recent.length >= 2 && (
                          <span className="text-[11px] tabular-nums text-muted-foreground">{recent.length}</span>
                        )}
                      </span>
                    </TabsTrigger>
                  </TabsList>
                </Tabs>
              </div>

              <CardContent className="px-4 py-4 sm:px-6 sm:py-5">
                {inspectTab === "stack" ? (
                  <div className="space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-sm font-medium text-foreground">{m.errors_frames()}</h3>
                      <div className="inline-flex items-center rounded-md bg-muted-surface p-0.5 text-xs">
                        <button
                          type="button"
                          aria-pressed={stackMode === "structured"}
                          onClick={() => setStackMode("structured")}
                          className={`rounded px-2.5 py-1 font-medium transition-colors ${
                            stackMode === "structured" ? "bg-card text-foreground" : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {m.errors_stack_structured()}
                        </button>
                        <button
                          type="button"
                          aria-pressed={stackMode === "raw"}
                          onClick={() => setStackMode("raw")}
                          className={`rounded px-2.5 py-1 font-medium transition-colors ${
                            stackMode === "raw" ? "bg-card text-foreground" : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {m.errors_stack_raw()}
                        </button>
                      </div>
                    </div>

                    {stackMode === "structured" ? (
                      activeFrames.length > 0 ? (
                        <div className="space-y-4">
                          <ol className="divide-y divide-border overflow-hidden rounded-md border border-border">
                            {activeFrames.map((raw, idx) => {
                              const frame = parseStoredFrame(raw);
                              const isTop = idx === 0;
                              return (
                                <li
                                  key={`${raw}-${idx}`}
                                  className="relative flex flex-wrap items-center justify-between gap-2 bg-card px-3.5 py-2.5 text-xs"
                                  style={isTop ? { backgroundColor: "color-mix(in srgb, var(--vital-poor) 4%, var(--card))" } : undefined}
                                >
                                  {isTop && (
                                    <span
                                      aria-hidden="true"
                                      className="absolute bottom-0 left-0 top-0 w-0.5"
                                      style={{ backgroundColor: "var(--vital-poor)" }}
                                    />
                                  )}
                                  <div className="min-w-0 flex-1 space-y-1 pl-1">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <span className="font-mono text-[11px] tabular-nums text-muted-foreground">#{idx}</span>
                                      <span className={`font-mono font-medium ${frame.fn ? "text-foreground" : "italic text-muted-foreground"}`}>
                                        {frame.fn || m.errors_anonymous_fn()}
                                      </span>
                                      {isTop && (
                                        <span
                                          className="rounded px-1.5 py-0.5 text-[10px] font-medium"
                                          style={{
                                            color: "var(--vital-poor-text)",
                                            backgroundColor: "color-mix(in srgb, var(--vital-poor) 12%, transparent)",
                                          }}
                                        >
                                          {m.errors_top_frame()}
                                        </span>
                                      )}
                                    </div>
                                    <div className="truncate font-mono text-[11px] text-muted-foreground" title={frame.path}>
                                      {frame.path}
                                    </div>
                                  </div>
                                  {frame.line && (
                                    <span className="shrink-0 rounded bg-muted-surface px-2 py-0.5 font-mono text-[11px] tabular-nums text-foreground">
                                      {frame.line}{frame.col ? `:${frame.col}` : ""}
                                    </span>
                                  )}
                                </li>
                              );
                            })}
                          </ol>
                          <ErrorCodeViewer name="stacktrace.js" contents={stackDoc} lang="javascript" />
                        </div>
                      ) : (
                        <div className="space-y-3">
                          <p className="text-sm text-muted-foreground">{m.errors_no_frames()}</p>
                          <ErrorCodeViewer name="error-event.json" contents={payloadJson} lang="json" />
                        </div>
                      )
                    ) : (
                      <ErrorCodeViewer name="stacktrace.js" contents={stackDoc} lang="javascript" />
                    )}
                  </div>
                ) : inspectTab === "event" ? (
                  <ErrorCodeViewer name="error-event.json" contents={payloadJson} lang="json" />
                ) : recent.length < 2 || !diffOldFile || !diffNewFile ? (
                  <div className="space-y-3">
                    <p className="text-sm text-muted-foreground">{m.errors_diff_need_two()}</p>
                    <ErrorCodeViewer name="error-event.json" contents={payloadJson} lang="json" />
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2.5">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <div className="flex items-center gap-1.5">
                          <span className="shrink-0 text-xs text-muted-foreground">{m.errors_diff_baseline()}</span>
                          <Select value={String(safeBaseIdx)} onValueChange={(v) => setDiffBaseIdx(Number(v))}>
                            <SelectTrigger aria-label={m.errors_diff_baseline()} className="h-8 w-52 text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {recent.map((occ, idx) => (
                                <SelectItem key={`base-${occ.sessionId}-${occ.at}-${idx}`} value={String(idx)}>
                                  {formatOccOption(occ, idx)}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span className="shrink-0 text-xs text-muted-foreground">{m.errors_diff_target()}</span>
                          <Select value={String(safeTargetIdx)} onValueChange={(v) => setDiffTargetIdx(Number(v))}>
                            <SelectTrigger aria-label={m.errors_diff_target()} className="h-8 w-52 text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {recent.map((occ, idx) => (
                                <SelectItem key={`target-${occ.sessionId}-${occ.at}-${idx}`} value={String(idx)}>
                                  {formatOccOption(occ, idx)}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      </div>
                      <div className="inline-flex items-center rounded-md bg-muted-surface p-0.5 text-xs">
                        <button
                          type="button"
                          aria-pressed={diffStyle === "unified"}
                          onClick={() => setDiffStyle("unified")}
                          className={`rounded px-2.5 py-1 font-medium transition-colors ${
                            diffStyle === "unified" ? "bg-card text-foreground" : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {m.errors_diff_unified()}
                        </button>
                        <button
                          type="button"
                          aria-pressed={diffStyle === "split"}
                          onClick={() => setDiffStyle("split")}
                          className={`rounded px-2.5 py-1 font-medium transition-colors ${
                            diffStyle === "split" ? "bg-card text-foreground" : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {m.errors_diff_split()}
                        </button>
                      </div>
                    </div>

                    {diffOldFile.contents === diffNewFile.contents ? (
                      <div className="space-y-3">
                        <p className="rounded-md bg-muted-surface px-3 py-2 text-xs text-muted-foreground">
                          {m.errors_diff_no_changes()}
                        </p>
                        <ErrorCodeViewer name={diffNewFile.name} contents={diffNewFile.contents} lang="json" />
                      </div>
                    ) : (
                      <ErrorDiffViewer oldFile={diffOldFile} newFile={diffNewFile} diffStyle={diffStyle} />
                    )}
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Recent Occurrences Stream Card */}
            <Card className="gap-0 overflow-hidden py-0">
              <div className="border-b border-border px-4 py-3 sm:px-6">
                <h2 className="text-sm font-medium text-foreground">{m.errors_recent()}</h2>
              </div>
              <ul className="divide-y divide-border text-sm">
                {recent.map((row, i) => {
                  const selected = i === safeIdx;
                  return (
                    <li
                      key={`${row.sessionId}-${row.at}-${i}`}
                      className={`flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 transition-colors sm:px-6 ${
                        selected ? "bg-muted/50" : "hover:bg-muted-surface"
                      }`}
                    >
                      <button
                        type="button"
                        aria-current={selected ? "true" : undefined}
                        onClick={() => setEventIdx(i)}
                        className="min-w-0 flex-1 text-left focus-visible:outline-2 focus-visible:outline-ring"
                      >
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-xs tabular-nums text-muted-foreground">#{i + 1}</span>
                          <span className="truncate font-mono text-xs font-medium text-foreground" title={row.pathname}>
                            {row.pathname || "/"}
                          </span>
                          {row.release && (
                            <span className="font-mono text-[11px] text-muted-foreground">· {row.release}</span>
                          )}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                          <span className="tabular-nums">
                            {new Date(row.at).toLocaleString(locale, { timeZone: site.timezone, dateStyle: "short", timeStyle: "medium" })}
                          </span>
                          {row.browser && (
                            <span className="inline-flex items-center gap-1">
                              <BrandIcon kind="browser" name={row.browser} />
                              {row.browser}
                            </span>
                          )}
                          {row.os && <span>{row.os}</span>}
                          {row.source && <span>· {label(sourceLabels, row.source)}</span>}
                        </div>
                      </button>
                      {row.sessionId && (
                        <Button variant="outline" size="32" onClick={() => setSession(row.sessionId)}>
                          {m.errors_view_session()}
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </Card>
          </div>

          {/* Right Sidebar: Metrics, Frequency & Sentry Tag Distributions */}
          <aside className="min-w-0 space-y-5">
            <Card className="gap-0 overflow-hidden py-0">
              <dl className="grid grid-cols-2 divide-x divide-border border-b border-border">
                <div className="px-4 py-3">
                  <dt className="text-xs text-muted-foreground">{m.errors_col_occurrences()}</dt>
                  <dd className="mt-0.5 text-xl font-semibold tabular-nums" title={formatExactNumber(issue.occurrences)}>
                    {formatNumber(issue.occurrences)}
                  </dd>
                </div>
                <div className="px-4 py-3">
                  <dt className="text-xs text-muted-foreground">{m.errors_col_visitors()}</dt>
                  <dd className="mt-0.5 text-xl font-semibold tabular-nums" title={formatExactNumber(issue.visitors)}>
                    {formatNumber(issue.visitors)}
                  </dd>
                </div>
              </dl>
              <CardContent className="space-y-4 px-4 py-4">
                <VolumeTrendChart trend={issue.trend} range={range} buckets={detail.trendBuckets} timezone={site.timezone} compact />
                <dl className="space-y-2 border-t border-border pt-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">{m.errors_col_last_seen()}</dt>
                    <dd
                      className="text-right font-medium text-foreground"
                      title={new Date(issue.lastSeen).toLocaleString(locale, { timeZone: site.timezone })}
                    >
                      {formatRelativeTime(issue.lastSeen, now, locale, site.timezone)}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">{m.errors_col_first_seen()}</dt>
                    <dd
                      className="text-right text-foreground tabular-nums"
                      title={new Date(issue.firstSeen).toLocaleString(locale, { timeZone: site.timezone })}
                    >
                      {new Date(issue.firstSeen).toLocaleString(locale, { timeZone: site.timezone, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">{m.errors_tag_origin()}</dt>
                    <dd className="text-right text-foreground">{label(originLabels, issue.origin)}</dd>
                  </div>
                  {issue.release && (
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-muted-foreground">{m.errors_breakdown_release()}</dt>
                      <dd className="font-mono text-foreground">{issue.release}</dd>
                    </div>
                  )}
                </dl>
              </CardContent>
            </Card>

            {/* Sentry-style Tag Distributions */}
            <Card className="gap-0 overflow-hidden py-0">
              <div className="border-b border-border px-4 py-3">
                <h2 className="text-sm font-medium text-foreground">{m.errors_tag_distributions()}</h2>
              </div>
              <CardContent className="divide-y divide-border px-4 py-1">
                {(Object.keys(breakdownLabels) as ErrorBreakdownDimension[]).map((dimension) => {
                  const rows = detail.breakdowns[dimension];
                  if (!rows.length) return null;
                  const rowsSum = rows.reduce((sum, r) => sum + r.occurrences, 0);
                  const totalOcc = Math.max(1, issue.occurrences, rowsSum);
                  const top = rows.slice(0, 5);
                  const topSum = top.reduce((sum, r) => sum + r.occurrences, 0);
                  const remainder = Math.max(0, totalOcc - topSum);
                  const hasMoreValues = rows.length >= ERROR_DETAIL_ROWS && rowsSum < totalOcc;
                  const filterDim = breakdownFilter[dimension];
                  return (
                    <section key={dimension} className="space-y-2 py-3">
                      <div className="flex items-center justify-between text-xs">
                        <h3 className="font-medium text-foreground">{breakdownLabels[dimension]()}</h3>
                        <span className="tabular-nums text-muted-foreground">
                          {hasMoreValues ? `${rows.length}+` : rows.length}
                        </span>
                      </div>
                      <div className="flex h-1.5 w-full gap-0.5 overflow-hidden rounded-full bg-muted-surface">
                        {top.map((row, idx) => (
                          <span
                            key={row.name || `empty-${idx}`}
                            style={{
                              flex: `${row.occurrences} 0 0`,
                              backgroundColor: distributionPalette[idx % distributionPalette.length],
                            }}
                            title={`${row.name || m.errors_unset()}: ${Math.round((row.occurrences / totalOcc) * 100)}%`}
                          />
                        ))}
                        {remainder > 0 && (
                          <span
                            style={{
                              flex: `${remainder} 0 0`,
                              backgroundColor: "var(--views-other)",
                            }}
                            title={`${m.crawler_other_operators()}: ${Math.round((remainder / totalOcc) * 100)}%`}
                          />
                        )}
                      </div>
                      <ul className="space-y-1 text-xs">
                        {top.map((row, idx) => {
                          const share = Math.round((row.occurrences / totalOcc) * 100);
                          const brand = filterDim ? brandTarget(filterDim, row.name) : null;
                          const canClick = Boolean(row.name && (filterDim ? onFilter : dimension === "release"));
                          const content = (
                            <>
                              <span
                                aria-hidden="true"
                                className="size-2 shrink-0 rounded-full"
                                style={{ backgroundColor: distributionPalette[idx % distributionPalette.length] }}
                              />
                              {brand && <BrandIcon kind={brand.kind} name={brand.name} />}
                              <span className="min-w-0 flex-1 truncate text-left" title={row.name || m.errors_unset()}>
                                {row.name || m.errors_unset()}
                              </span>
                              <span className="shrink-0 tabular-nums text-muted-foreground" title={m.errors_breakdown_visitors({ count: formatExactNumber(row.visitors) })}>
                                {share}% · {formatNumber(row.occurrences)}
                              </span>
                            </>
                          );
                          return (
                            <li key={row.name || `row-${idx}`}>
                              {canClick ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (filterDim && onFilter) onFilter(filterDim, row.name);
                                    else if (dimension === "release") onFilterRelease(row.name);
                                  }}
                                  aria-label={m.errors_filter_by_tag({ key: breakdownLabels[dimension](), value: row.name })}
                                  className="flex w-full items-center gap-2 rounded px-1 py-0.5 transition-colors hover:bg-muted-surface hover:text-primary"
                                >
                                  {content}
                                </button>
                              ) : (
                                <div className="flex items-center gap-2 px-1 py-0.5">{content}</div>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    </section>
                  );
                })}
              </CardContent>
            </Card>
          </aside>
        </div>
      )}

      <Dialog open={!!session} onOpenChange={(value) => { if (!value) setSession(null); }}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{m.errors_session_title()}</DialogTitle>
            <DialogDescription>{session}</DialogDescription>
          </DialogHeader>
          {session && <Timeline site={site} scope={{ start: range.start, end: range.end, filters: [] }} id={session} />}
        </DialogContent>
      </Dialog>
    </section>
  );
}

function TagPill({
  label: tagLabel,
  value,
  mono = false,
  icon,
  onClick,
}: {
  label: string;
  value: string;
  mono?: boolean;
  icon?: React.ReactNode;
  onClick?: () => void;
}) {
  const inner = (
    <>
      <span className="border-r border-border bg-muted/40 px-2 py-1 text-[11px] font-medium text-muted-foreground">
        {tagLabel}
      </span>
      <span className={`inline-flex max-w-48 items-center gap-1.5 px-2 py-1 text-xs text-foreground ${mono ? "font-mono" : ""}`}>
        {icon}
        <span className="truncate" title={value}>{value}</span>
      </span>
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        aria-label={m.errors_filter_by_tag({ key: tagLabel, value })}
        className="inline-flex max-w-full items-center overflow-hidden rounded-md border border-border bg-card transition-colors hover:bg-muted-surface focus-visible:outline-2 focus-visible:outline-ring"
      >
        {inner}
      </button>
    );
  }

  return (
    <span className="inline-flex max-w-full items-center overflow-hidden rounded-md border border-border bg-card">
      {inner}
    </span>
  );
}
