import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { hashKey, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import {
  errorIssueOrigins, siteRouteKey,
  type DashboardFilter, type ErrorBreakdownDimension, type ErrorIssue, type ErrorIssueDetail, type ErrorsReport, type ReportDimension, type Site,
} from "@evumi/shared";
import { EmptyState, ErrorState, formatExactNumber, formatNumber } from "@evumi/ui";
import { DataTable, type SortingState } from "@evumi/data-table";
import { Button } from "@evumi/ui/components/button";
import { Card, CardContent } from "@evumi/ui/components/card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@evumi/ui/components/dialog";
import { Input } from "@evumi/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@evumi/ui/components/select";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { ChevronLeft, ChevronRight, Code2, Search } from "lucide-react";
import { api } from "../../lib/api";
import { bucketStart, errorIssueKey, errorOrder, errorsKey, filtersSelectOtherEvents, issueTitle, sparklinePoints } from "../../lib/errors";
import { reportRefreshWindow } from "../../lib/report-query";
import { safeDateSelection, safeReportRange, type DateSelection } from "../../lib/report-range";
import { Timeline } from "../details/detail-page";

const pageSize = 10;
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
const breakdownFilter: Partial<Record<ErrorBreakdownDimension, ReportDimension>> = { page: "page", browser: "browser", os: "os", device: "device" };
const label = (map: Record<string, () => string>, key: string) => (map[key] ?? (() => key))();

/** Equal-slice trend as a small line; the label carries the numbers for readers who cannot see it. */
function Trend({ trend, range, buckets, wide = false }: { trend: number[]; range: { start: number; end: number }; buckets: number; wide?: boolean }) {
  const width = wide ? 320 : 96, height = wide ? 64 : 24;
  const total = trend.reduce((sum, value) => sum + value, 0);
  const peak = trend.indexOf(Math.max(...trend));
  const text = m.errors_trend_label({ count: formatExactNumber(total), date: new Date(bucketStart(range, buckets, peak)).toLocaleDateString(getLocale()) });
  return (
    <svg role="img" aria-label={text} viewBox={`0 0 ${width} ${height}`} className={wide ? "h-16 w-full max-w-xl" : "h-6 w-24"} preserveAspectRatio="none">
      <title>{text}</title>
      <polyline fill="none" stroke="var(--views-1)" strokeWidth="1.5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" points={sparklinePoints(trend, width, height)} />
    </svg>
  );
}

export function ErrorsPage({
  site, selection, filters, now,
}: {
  site: Site;
  selection: DateSelection;
  filters: DashboardFilter[];
  now?: number;
}) {
  const [sorting, setSorting] = useState<SortingState>([{ id: "occurrences", desc: true }]);
  const [search, setSearch] = useState("");
  const [release, setRelease] = useState("");
  const [origin, setOrigin] = useState("");
  const [page, setPage] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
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
  const deferred = useDeferredValue(search), order = errorOrder(sorting);
  // A stable cutoff per selection, like the other detail pages: the range does not move while reading.
  const { at, effective, range } = useMemo(() => {
    const at = now ?? Date.now();
    const effective = safeDateSelection(selection, at, site.timezone);
    return { at, effective, range: safeReportRange(effective, at, site.timezone) };
  }, [now, selection.period, selection.from, selection.to, selection.comparison, selection.compareFrom, selection.compareTo, selection.matchDayOfWeek, site.timezone]);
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
    queryFn: ({ signal }: { signal: AbortSignal }) => api<ErrorsReport>(`/api/sites/${site.id}/reports/errors`, { start: range.start, end: range.end, filters, ...options }, undefined, signal),
  });
  const header = (
    <div>
      <h1 className="text-2xl font-semibold">{m.errors_title()}</h1>
      <p className="mt-1 max-w-3xl text-sm leading-6 text-muted-foreground">{m.errors_description()}</p>
    </div>
  );
  const data = query.data;
  if (query.error && !data) return <section className="space-y-5">{header}<ErrorState error={query.error} retry={() => void query.refetch()} /></section>;
  if (!data) return <section className="space-y-5">{header}<Skeleton className="h-96 w-full" /></section>;

  const reset = (change: () => void) => { change(); setPage(0); };
  const nothing = data.summary.occurrences === 0 && data.total === 0 && !deferred && !release && !origin;
  const noise = data.summary.noise.extension + data.summary.noise.opaque;
  const shown = effectivePage + 1;
  return (
    <section className="grid min-w-0 grid-cols-1 gap-6">
      {header}
      {nothing && !noise ? (
        <EmptyState
          title={m.errors_empty_title()}
          action={site.canEdit && !filters.length ? (
            <Button asChild variant="outline" iconLeft={<Code2 />}>
              <Link to="/$domain/settings/$section" params={{ domain: siteRouteKey(site), section: "installation" }} search={{}}>{m.errors_enable()}</Link>
            </Button>
          ) : undefined}
        >
          {filtersSelectOtherEvents(filters) ? m.errors_empty_other_events() : filters.length ? m.errors_empty_filtered() : m.errors_empty_body()}
        </EmptyState>
      ) : (
        <>
          <Card className="gap-0 overflow-hidden py-0">
            <CardContent className="grid gap-4 px-4 py-4 sm:grid-cols-[auto_1fr] sm:px-6">
              <dl className="grid min-w-0 grid-cols-2 gap-4 min-[420px]:grid-cols-3 sm:gap-6">
                {([
                  [m.errors_kpi_occurrences(), data.summary.occurrences],
                  [m.errors_kpi_visitors(), data.summary.visitors],
                  [m.errors_kpi_issues(), data.summary.issues],
                ] as const).map(([name, value]) => (
                  <div key={name} className="min-w-0">
                    <dt className="text-xs font-medium leading-4 text-muted-foreground">{name}</dt>
                    <dd className="text-2xl font-semibold tabular-nums" title={formatExactNumber(value)}>{formatNumber(value)}</dd>
                  </div>
                ))}
              </dl>
              <Trend trend={data.summary.trend} range={range} buckets={data.trendBuckets} wide />
            </CardContent>
            {noise > 0 && (
              <p className="border-t border-border px-4 py-2 text-xs leading-5 text-muted-foreground sm:px-6" title={m.errors_noise_detail({ extension: data.summary.noise.extension, opaque: data.summary.noise.opaque })}>
                {m.errors_noise({ count: formatExactNumber(noise) })}
              </p>
            )}
          </Card>
          <Card className="gap-0 py-0">
            <CardContent className="px-4 py-4 sm:px-5">
              <div className="mb-3 flex flex-wrap items-center gap-3">
                <div className="relative w-full sm:w-72">
                  <Search className="absolute left-3 top-2.5 size-4 text-muted-foreground" />
                  <Input aria-label={m.errors_search_label()} placeholder={m.errors_search_placeholder()} className="h-9 pl-9" value={search} onChange={(event) => reset(() => setSearch(event.target.value))} />
                </div>
                <Select value={release || "__all"} onValueChange={(value) => reset(() => setRelease(value === "__all" ? "" : value))}>
                  <SelectTrigger aria-label={m.errors_release_label()} className="h-9 w-44"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__all">{m.errors_release_all()}</SelectItem>
                    {[...new Set([...(release ? [release] : []), ...data.releases])].map((value) => <SelectItem key={value} value={value}>{value}</SelectItem>)}
                  </SelectContent>
                </Select>
                <Select value={origin || "__all"} onValueChange={(value) => reset(() => setOrigin(value === "__all" ? "" : value))}>
                  <SelectTrigger aria-label={m.errors_origin_label()} className="h-9 w-44"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__all">{m.errors_origin_all()}</SelectItem>
                    {errorIssueOrigins.map((value) => <SelectItem key={value} value={value}>{label(originLabels, value)}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              {query.error ? <ErrorState error={query.error} retry={() => void query.refetch()} /> : (
                <div aria-busy={query.isFetching}>
                  <DataTable
                    manualSorting
                    sorting={sorting}
                    onSortingChange={(next) => reset(() => setSorting(next))}
                    minWidth={860}
                    label={m.errors_title()}
                    empty={deferred || release || origin ? m.errors_no_match() : m.errors_empty_body()}
                    data={data.issues}
                    columns={[
                      {
                        id: "issue", enableSorting: false, header: m.errors_col_issue(),
                        cell: ({ row }) => {
                          const issue = row.original;
                          return (
                            <Button variant="ghost" title={issueTitle(issue)} aria-label={m.errors_open_issue({ message: issueTitle(issue) })}
                              className="h-auto min-w-0 flex-col items-start gap-0.5 rounded-sm px-0 py-1 text-left font-normal hover:underline" onClick={() => setOpen(issue.fingerprint)}>
                              <span className="block max-w-full truncate font-medium">{issue.type}</span>
                              <span className="block max-w-full truncate text-xs text-muted-foreground">{issue.message || m.errors_no_message()}</span>
                              <span className="text-xs text-muted-foreground">{label(originLabels, issue.origin)}{issue.release ? ` · ${issue.release}` : ""}</span>
                            </Button>
                          );
                        },
                      },
                      { id: "occurrences", accessorKey: "occurrences", sortDescFirst: true, header: m.errors_col_occurrences(), size: 110, cell: ({ row }) => <span title={formatExactNumber(row.original.occurrences)}>{formatNumber(row.original.occurrences)}</span> },
                      { id: "visitors", accessorKey: "visitors", sortDescFirst: true, header: m.errors_col_visitors(), size: 100, cell: ({ row }) => <span title={formatExactNumber(row.original.visitors)}>{formatNumber(row.original.visitors)}</span> },
                      { id: "firstSeen", accessorKey: "firstSeen", sortDescFirst: true, header: m.errors_col_first_seen(), size: 168, cell: ({ row }) => <span className="whitespace-nowrap text-xs">{new Date(row.original.firstSeen).toLocaleString(getLocale(), { timeZone: site.timezone, dateStyle: "medium", timeStyle: "short" })}</span> },
                      { id: "lastSeen", accessorKey: "lastSeen", sortDescFirst: true, header: m.errors_col_last_seen(), size: 168, cell: ({ row }) => <span className="whitespace-nowrap text-xs">{new Date(row.original.lastSeen).toLocaleString(getLocale(), { timeZone: site.timezone, dateStyle: "medium", timeStyle: "short" })}</span> },
                      { id: "trend", enableSorting: false, header: m.errors_col_trend(), size: 120, cell: ({ row }) => <Trend trend={row.original.trend} range={range} buckets={data.trendBuckets} /> },
                    ]}
                  />
                  {data.total > pageSize && (
                    <div className="mt-2 flex items-center justify-between border-t border-border pt-3 text-xs text-muted-foreground">
                      <span>{m.total_76e547()} {formatNumber(data.total)} {m.items_page_6c7d68()} {shown} {m.label_d24d3c()}</span>
                      <div className="flex gap-2">
                        <Button variant="ghost" size="icon-32" aria-label={m.previous_c9b9ae()} disabled={!effectivePage || query.isFetching} onClick={() => setPage(effectivePage - 1)}><ChevronLeft /></Button>
                        <Button variant="ghost" size="icon-32" aria-label={m.next_8a8542()} disabled={!data.hasMore || query.isFetching} onClick={() => setPage(effectivePage + 1)}><ChevronRight /></Button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </CardContent>
          </Card>
        </>
      )}
      <div className="space-y-1.5 px-1 text-xs leading-5 text-muted-foreground">
        <p>{m.errors_note_range()}</p>
        <p>{m.errors_note_caps()}</p>
        <p>
          <Link to="/docs/$" params={{ _splat: "guides/error-tracking" }} className="font-medium text-primary underline-offset-4 hover:underline">{m.errors_docs_link()}</Link>
        </p>
      </div>
      <IssueDialog site={site} range={range} filters={filters} fingerprint={open} onClose={() => setOpen(null)} />
    </section>
  );
}

function IssueDialog({ site, range, filters, fingerprint, onClose }: {
  site: Site; range: { start: number; end: number }; filters: DashboardFilter[]; fingerprint: string | null; onClose: () => void;
}) {
  const [session, setSession] = useState<string | null>(null);
  useEffect(() => { setSession(null); }, [fingerprint]);
  const query = useQuery({
    queryKey: errorIssueKey(site, range, filters, fingerprint ?? ""),
    enabled: !!fingerprint,
    queryFn: ({ signal }: { signal: AbortSignal }) => api<ErrorIssueDetail>(`/api/sites/${site.id}/reports/errors/issue`, { start: range.start, end: range.end, filters, fingerprint }, undefined, signal),
  });
  const detail = query.data, issue: ErrorIssue | null | undefined = detail?.issue;
  return (
    <>
      <Dialog open={!!fingerprint} onOpenChange={(value) => { if (!value) { setSession(null); onClose(); } }}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle className="break-words">{issue ? issue.type : m.errors_detail_title()}</DialogTitle>
            <DialogDescription className="break-words">{issue ? issue.message || m.errors_no_message() : fingerprint}</DialogDescription>
          </DialogHeader>
          {query.error ? <ErrorState error={query.error} retry={() => void query.refetch()} /> : !detail ? <Skeleton className="h-64 w-full" /> : !issue ? (
            <p className="text-sm text-muted-foreground">{m.errors_issue_not_found()}</p>
          ) : (
            <div className="space-y-6">
              <div className="flex flex-wrap items-end gap-6 text-sm">
                <div><div className="text-xs text-muted-foreground">{m.errors_col_occurrences()}</div><strong className="text-xl tabular-nums">{formatNumber(issue.occurrences)}</strong></div>
                <div><div className="text-xs text-muted-foreground">{m.errors_col_visitors()}</div><strong className="text-xl tabular-nums">{formatNumber(issue.visitors)}</strong></div>
                <Trend trend={issue.trend} range={range} buckets={detail.trendBuckets} wide />
              </div>
              <section>
                <h3 className="mb-2 text-sm font-medium">{m.errors_frames()}</h3>
                {detail.frames.length ? <pre className="overflow-auto rounded bg-muted-surface p-3 text-xs leading-5">{detail.frames.join("\n")}</pre> : <p className="text-sm text-muted-foreground">{m.errors_no_frames()}</p>}
              </section>
              <div className="grid gap-4 sm:grid-cols-2">
                {(Object.keys(breakdownLabels) as ErrorBreakdownDimension[]).map((dimension) => (
                  <section key={dimension}>
                    <h3 className="mb-1 text-sm font-medium">{breakdownLabels[dimension]()}</h3>
                    <ul className="space-y-0.5 text-sm">
                      {detail.breakdowns[dimension].map((row) => (
                        <li key={row.name} className="flex justify-between gap-3">
                          <span className="truncate" title={row.name}>{row.name || m.errors_unset()}</span>
                          <span className="tabular-nums text-muted-foreground" title={m.errors_breakdown_visitors({ count: formatExactNumber(row.visitors) })}>{formatNumber(row.occurrences)}</span>
                        </li>
                      ))}
                    </ul>
                  </section>
                ))}
              </div>
              <section>
                <h3 className="mb-2 text-sm font-medium">{m.errors_recent()}</h3>
                <ul className="divide-y divide-border text-sm">
                  {detail.recent.map((row, i) => (
                    <li key={`${row.sessionId}-${row.at}-${i}`} className="flex flex-wrap items-center justify-between gap-2 py-2">
                      <div className="min-w-0">
                        <div className="truncate" title={row.pathname}>{row.pathname}</div>
                        <div className="text-xs text-muted-foreground">
                          {new Date(row.at).toLocaleString(getLocale(), { timeZone: site.timezone })} · {[row.browser, row.os, row.release, label(sourceLabels, row.source)].filter(Boolean).join(" · ")}
                        </div>
                      </div>
                      {row.sessionId && <Button variant="outline" size="32" onClick={() => setSession(row.sessionId)}>{m.errors_view_session()}</Button>}
                    </li>
                  ))}
                </ul>
              </section>
            </div>
          )}
        </DialogContent>
      </Dialog>
      <Dialog open={!!session} onOpenChange={(value) => { if (!value) setSession(null); }}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader><DialogTitle>{m.errors_session_title()}</DialogTitle><DialogDescription>{session}</DialogDescription></DialogHeader>
          {session && <Timeline site={site} scope={{ start: range.start, end: range.end, filters: [] }} id={session} />}
        </DialogContent>
      </Dialog>
    </>
  );
}
