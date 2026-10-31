import { breakdownCard } from "@evumi/shared";
import { canFilterDimension, hasBreakdownSessionMetrics, type BreakdownOrder } from "@evumi/shared";
import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import { useReportTab } from "../../lib/use-report-tab";
import { reportPageUrl } from "./page-url";
import { reportCsv } from "./report-export";
import { HistoryNote } from "./history-note";
import { BrandIcon } from "./brand-icon";
import { Input } from "@evumi/ui/components/input";
import { useDeferredValue, useRef } from "react";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@evumi/ui/components/dropdown-menu";
import { ChevronDown } from "lucide-react";
import { useState, type CSSProperties, type ReactNode } from "react";
import { hashKey, useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent } from "@evumi/ui/components/card";
import { Button } from "@evumi/ui/components/button";
import {
  Tabs,
  TabsList,
  TabsTrigger,
  TabsContent,
} from "@evumi/ui/components/tabs";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@evumi/ui/components/dialog";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { WorldMap } from "@evumi/ui/components/world-map";
import { ErrorState, formatNumber, formatExactNumber } from "@evumi/ui";
import { DataTable, type SortingState } from "@evumi/data-table";
import {
  ExternalLink,
  Maximize,
  Download,
  Globe,
  Link2,
  Monitor,
  Smartphone,
} from "lucide-react";
import type {
  Site,
  ReportDimension,
  ReportFilter,
  DimensionReport,
} from "@evumi/shared";
import { api } from "../../lib/api";
import { reportBody, reportQueryOptions, type ReportScope } from "../../lib/report-query";
export type Scope = ReportScope;
export const reportTabClass =
  "flex-none rounded-none border-b-2 border-transparent px-0 pt-1 pb-4 text-xs [--ui-tabs-trigger-bg-active:transparent] [--ui-tabs-trigger-shadow-active:none] data-[state=active]:border-foreground";
const labels: Record<string, string> = {
  get source() { return m.sources_a488e9(); },
  get goal() { return m.goals_57060c(); },
  get channel() { return m.channels_c35ffb(); },
  get utm_campaign() { return m.campaigns_dc4fb5(); },
  get utm_source() { return m.utm_source_4ef45a(); },
  get utm_medium() { return m.utm_medium_2ed975(); },
  get utm_content() { return m.utm_content_fb9d3d(); },
  get utm_term() { return m.utm_term_3ad242(); },
  get page() { return m.pages_452c7b(); },
  get entry_page() { return m.entry_pages_b2fc1f(); },
  get exit_page() { return m.exit_pages_68962c(); },
  get browser() { return m.browsers_e19c3b(); },
  get os() { return m.operating_systems_360480(); },
  get device() { return m.devices_e15064(); },
  get country() { return m.countries_0cc659(); },
  get region() { return m.regions_0b5daa(); },
  get city() { return m.cities_ed84a1(); },
  get event() { return m.events_c56020(); },
};
export function dimensionLabel(value: string) {
  return labels[value] || value.replace(/^prop:/, "");
}
const names: Record<string, string> = {
  get Direct() { return m.direct_762cd9(); },
  get Referral() { return m.referral_39637f(); },
  get "Organic Search"() { return m.organic_search_c35e3b(); },
  get "Paid Search"() { return m.paid_search_d58ff5(); },
  get "Organic Social"() { return m.organic_social_2d46f4(); },
  get "Paid Social"() { return m.paid_social_2504cf(); },
  get Email() { return m.email_3d708e(); },
  get Display() { return m.display_ads_a53623(); },
  get Desktop() { return m.desktop_f48d33(); },
  get Mobile() { return m.mobile_2e0733(); },
  get Tablet() { return m.tablet_2e48db(); },
};
function displayName(name: string, dimension: string) {
  if (!name || name === "(direct)")
    return dimension === "source"
      ? m.direct_none_16a099()
      : dimension.startsWith("prop:")
        ? m.empty_string_2f3347()
        : m.unknown_4d8c1c();
  if (name === "(not set)") return m.not_set_2f5f1d();
  if (dimension === "country" && /^[A-Z]{2}$/.test(name))
    return (
      new Intl.DisplayNames([getLocale()], { type: "region" }).of(name) || name
    );
  return names[name] || name;
}
export function ReportRows({
  filterable = true,
  data,
  dimension,
  domain,
  onFilter,
  order,
  onOrderChange,
}: {
  domain?: string;
  filterable?: boolean;
  data: DimensionReport;
  dimension: ReportDimension;
  order?: BreakdownOrder;
  onOrderChange?: (order: BreakdownOrder) => void;
  onFilter: (
    dimension: ReportDimension,
    value: string,
    missing?: boolean,
  ) => void;
}) {
  const max = Math.max(1, ...data.rows.map((r) => r.visitors ?? 0));
  const sessionMetrics = !!order && hasBreakdownSessionMetrics(dimension);
  const sorting: SortingState = order ? [{ id: order.sort, desc: order.direction === "desc" }] : [];
  return (
    <DataTable
      ranking
      enableSorting={!!order}
      manualSorting
      sorting={sorting}
      onSortingChange={update => {
        const next = (typeof update === "function" ? update(sorting) : update)[0];
        if (next) onOrderChange?.({ sort: next.id as BreakdownOrder["sort"], direction: next.desc ? "desc" : "asc" });
      }}
      minWidth={sessionMetrics ? 600 : undefined}
      data={data.rows}
      label={dimensionLabel(dimension)}
      columns={[
        {
          accessorKey: "name",
          sortDescFirst: false,
          header: dimensionLabel(dimension),
          cell: ({ row }) => {
            const label = row.original.missing ? m.not_set_2f5f1d() : displayName(row.original.name, dimension);
            const href = ["page", "entry_page", "exit_page"].includes(dimension) && !row.original.missing
              ? reportPageUrl(domain, row.original.name) : undefined;
            return <div className="report-bar group flex w-full items-center" style={{ "--share": `${(100 * (row.original.visitors ?? 0)) / max}%` } as CSSProperties}>
              <Button variant="ghost" title={label} disabled={!filterable}
                className="report-filter h-full min-w-0 flex-1 justify-start gap-2 rounded-sm px-0 font-normal hover:underline"
                onClick={() => onFilter(dimension, row.original.name, row.original.missing)}>
                {dimension === "source" || dimension === "browser" || dimension === "os" || dimension === "device" ? (
                  <BrandIcon kind={dimension} name={row.original.name} />
                ) : dimension === "country" && /^[A-Z]{2}$/.test(row.original.name) ? (
                  <span aria-hidden="true" className="inline-flex w-[18px] shrink-0 items-center justify-center">{String.fromCodePoint(...[...row.original.name].map(c => 127397 + c.charCodeAt(0)))}</span>
                ) : null}
                <span className="truncate">{label}</span>
              </Button>
              {href && <a href={href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer"
                aria-label={m.open_value_in_a_new_4da423({p0: label})} title={m.open_in_a_new_tab_79c5e0()}
                className="report-page-link ml-1 inline-flex h-full w-8 shrink-0 items-center justify-center rounded-sm text-muted-foreground opacity-0 hover:text-primary focus-visible:text-primary focus-visible:outline-2 focus-visible:outline-primary group-hover:opacity-100 group-focus-within:opacity-100">
                <ExternalLink className="size-3.5" aria-hidden="true" />
              </a>}
            </div>;
          },
        },
        {
          accessorKey: "visitors",
          sortDescFirst: true,
          header: m.visitors_8b358d(),
          size: dimension.includes("page") ? 130 : 96,
          cell: ({ getValue, row }) => (
            <span
              className="group inline-flex items-center justify-end gap-2"
              aria-label={formatExactNumber(row.original.visitors)}
              title={
                data.totalVisitors && row.original.visitors !== null
                  ? `${formatExactNumber(row.original.visitors)} · ${((row.original.visitors / data.totalVisitors) * 100).toFixed(1)}%`
                  : formatExactNumber(row.original.visitors)
              }
            >
              {formatNumber(getValue())}
              {dimension.includes("page") && (
                <span className="min-w-14 text-right text-muted-foreground">
                  {data.totalVisitors && row.original.visitors !== null
                    ? (
                        (row.original.visitors / data.totalVisitors) *
                        100
                      ).toFixed(1) + "%"
                    : "—"}
                </span>
              )}
            </span>
          ),
        },
        ...(sessionMetrics ? [
          {
            accessorKey: "bounceRate",
            header: m.bounce_rate_2ec91d(),
            size: 130,
            sortDescFirst: true,
            cell: ({ getValue }: { getValue: () => unknown }) => {
              const value = getValue() as number | null | undefined;
              return value == null ? "—" : `${new Intl.NumberFormat(getLocale(), { maximumFractionDigits: 1 }).format(value)}%`;
            },
          },
          {
            accessorKey: "visitDuration",
            header: m.visit_duration_a7d86f(),
            size: 150,
            sortDescFirst: true,
            cell: ({ getValue }: { getValue: () => unknown }) => {
              const value = getValue() as number | null | undefined;
              if (value == null) return "—";
              const seconds = Math.max(0, Math.round(value));
              return seconds < 60 ? m.values_e9dc5d({ p0: seconds }) : m.valuem_values_ce597b({ p0: Math.floor(seconds / 60), p1: seconds % 60 });
            },
          },
        ] : []),
      ]}
    />
  );
}
function exportRows(report: DimensionReport) {
  const csv = reportCsv(report);
  const url = URL.createObjectURL(
    new Blob(["\ufeff", csv], { type: "text/csv;charset=utf-8" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = "evumi-report.csv";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function ReportPanel({
  scope,
  tabs,
  initial,
  onFilter,
}: {
  scope: Scope;
  tabs: { id: ReportDimension | "map"; label: string }[];
  initial?: string;
  onFilter: (
    dimension: ReportDimension,
    value: string,
    missing?: boolean,
  ) => void;
}) {
  const client = useQueryClient();
  const expandTrigger = useRef<HTMLButtonElement>(null);
  const [tab, setTab] = useReportTab(scope.site.id, tabs[0]!.id, tabs.map(t => t.id), initial || tabs[0]!.id);
  const [expanded, setExpanded] = useState(false);
  const dimension = (tab === "map" ? "country" : tab) as ReportDimension, card = breakdownCard(dimension);
  const query = useQuery({
    ...reportQueryOptions<DimensionReport>(client, scope, card.path, [dimension, tab === "map" ? 250 : 9]),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      api<DimensionReport>(`/api/sites/${scope.site.id}${card.path}`, {
        ...reportBody(scope), property: card.property, limit: tab === "map" ? 250 : 9,
      }, undefined, signal),
  });
  const content = query.isPending ? (
    <div className="space-y-4 pt-4">
      {[0, 1, 2, 3, 4].map((i) => (
        <Skeleton key={i} className="h-6" />
      ))}
    </div>
  ) : query.error ? (
    <ErrorState
      error={query.error}
      retry={() => {
        void query.refetch();
      }}
    />
  ) : tab === "map" ? (
    <WorldMap
      rows={query.data.rows}
      onCountry={(code) => onFilter("country", code)}
    />
  ) : (
    <ReportRows data={query.data} dimension={dimension} domain={scope.site.publicAccess && scope.site.publicSettings?.hideName ? undefined : scope.site.domain} filterable={canFilterDimension(scope.site,dimension)} onFilter={onFilter} />
  );
  return (
    <Card className="min-h-[420px] gap-0 py-0">
      <CardContent className="px-4 py-4 sm:px-5">
        <Tabs value={tab} onValueChange={setTab}>
          <div className="mb-1 flex items-start gap-2 border-b border-border">
            <TabsList className="h-auto min-w-0 flex-1 justify-start gap-5 overflow-x-auto rounded-none bg-transparent p-0">
              {tabs
                .filter((t) => !t.id.startsWith("utm_"))
                .map((t) => (
                  <TabsTrigger
                    key={t.id}
                    value={t.id}
                    className={reportTabClass}
                  >
                    {t.label}
                  </TabsTrigger>
                ))}
              {tabs.some((t) => t.id.startsWith("utm_")) && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <TabsTrigger
                      value={tab.startsWith("utm_") ? tab : "utm_campaign"}
                      className={reportTabClass}
                    >
                      {m.campaigns_dc4fb5()} <ChevronDown className="ml-1 size-3" />
                    </TabsTrigger>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent>
                    {[
                      "utm_source",
                      "utm_medium",
                      "utm_campaign",
                      "utm_content",
                      "utm_term",
                    ].map((d) => (
                      <DropdownMenuItem key={d} onSelect={() => setTab(d)}>
                        {dimensionLabel(d)}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </TabsList>
            <Button
              variant="ghost"
              size="icon"
              className="-mt-1 size-8 shrink-0 text-muted-foreground"
              aria-label={m.expand_value_report_352725({p0: dimensionLabel(dimension)})}
              ref={expandTrigger}
              onClick={() => setExpanded(true)}
            >
              <Maximize className="size-4" />
            </Button>
          </div>
          <TabsContent value={tab} className="mt-0">
            {content}
            <HistoryNote history={query.data?.history} label={dimensionLabel(dimension)}/>
          </TabsContent>
        </Tabs>
      </CardContent>
      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            expandTrigger.current?.focus({ preventScroll: true });
          }}
          className="flex max-h-[90dvh] flex-col gap-4 overflow-hidden sm:max-w-4xl"
        >
          <DialogHeader className="shrink-0">
            <DialogTitle>{dimensionLabel(dimension)}</DialogTitle>
            <DialogDescription>
              {scope.site.domain} {m.current_dates_and_filters_1d07ab()} </DialogDescription>
          </DialogHeader>
          <ExpandedReport
            key={`${scope.site.id}:${dimension}`}
            scope={scope}
            dimension={dimension}
            onFilter={(d, v, m) => {
              setExpanded(false);
              onFilter(d, v, m);
            }}
          />
        </DialogContent>
      </Dialog>
    </Card>
  );
}
export function ExpandedReport({
  scope,
  dimension,
  onFilter,
}: {
  scope: Scope;
  dimension: ReportDimension;
  onFilter: (d: ReportDimension, v: string, m?: boolean) => void;
}) {
  const client = useQueryClient();
  const [search, setSearch] = useState(""),
    [offset, setOffset] = useState(0),
    [order, setOrder] = useState<BreakdownOrder>({ sort: "visitors", direction: "desc" }),
    deferred = useDeferredValue(search),
    limit = 100,
    card = breakdownCard(dimension);
  const options = reportQueryOptions<DimensionReport>(client, scope, `${card.path}/expanded`, [dimension, deferred, offset, order]);
  // Retain rows during search, sort and pagination, but never across sites, dates or filters.
  const context = hashKey(reportQueryOptions(client, scope, `${card.path}/expanded`, [dimension]).queryKey.slice(0, 4));
  const query = useQuery({
    ...options,
    meta: { reportContext: context },
    placeholderData: (previous, previousQuery) => previousQuery?.meta?.reportContext === context ? previous : options.placeholderData(),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      api<DimensionReport>(`/api/sites/${scope.site.id}${card.path}`, {
        ...reportBody(scope),
        property: card.property,
        ...order,
        search: deferred,
        offset,
        limit,
      }, undefined, signal),
  });
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-3">
        <Input
          className="min-w-0 flex-1"
          aria-label={m.search_report_08e726()}
          placeholder={m.search_value_ae41bc({p0: dimensionLabel(dimension)})}
          disabled={!canFilterDimension(scope.site,dimension)}
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setOffset(0);
          }}
        />
        <Button
          variant="outline"
          size="sm"
          disabled={!query.data?.rows.length || query.isFetching || search !== deferred}
          onClick={() => query.data && exportRows(query.data)}
        >
          <Download className="size-4" />
          {m.export_this_page_454631()} </Button>
      </div>
      <div className="min-h-40 min-w-0 overflow-auto" aria-busy={query.isFetching || search !== deferred}>
        {query.error ? (
          <ErrorState error={query.error} retry={() => void query.refetch()} />
        ) : query.isPending ? (
          <Skeleton className="h-64" />
        ) : (
          <ReportRows
            domain={scope.site.publicAccess && scope.site.publicSettings?.hideName ? undefined : scope.site.domain} filterable={canFilterDimension(scope.site,dimension)}
            data={query.data}
            dimension={dimension}
            order={order}
            onOrderChange={next => { setOrder(next); setOffset(0); }}
            onFilter={onFilter}
          />
        )}
      </div>
      <HistoryNote history={query.data?.history} label={dimensionLabel(dimension)}/>
      <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border pt-3">
        <span className="text-xs text-muted-foreground">
          {query.data?.rows.length
            ? `${offset + 1}–${offset + query.data.rows.length}`
            : m.no_matching_data_d23d0e()}
        </span>
        <div className="flex gap-2">
          <Button
            variant="ghost"
            size="sm"
            disabled={!offset || query.isFetching || search !== deferred}
            onClick={() => setOffset((v) => Math.max(0, v - limit))}
          >
            {m.previous_c9b9ae()} </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={!query.data?.hasMore || query.isFetching || search !== deferred}
            onClick={() => setOffset((v) => v + limit)}
          >
            {m.next_8a8542()} </Button>
        </div>
      </div>
    </>
  );
}
