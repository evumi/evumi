import { dimensionLabel, ReportRows } from "./report-rows";
export { dimensionLabel, ReportRows } from "./report-rows";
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
import { memo, useRef } from "react";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@evumi/ui/components/dropdown-menu";
import { ChevronDown } from "lucide-react";
import { Suspense, useState, type CSSProperties, type ReactNode } from "react";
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
import { ErrorState, formatNumber, formatExactNumber } from "@evumi/ui";
import { preloadableLazy } from "../../lib/preloadable-lazy";
import { useDebouncedValue } from "../../lib/use-debounced-value";
const LazyWorldMap = preloadableLazy(() =>
  import("@evumi/ui/components/world-map").then((mod) => mod.WorldMap),
);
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
import { api, apiErrorMessage, readJson } from "../../lib/api";
import { reportBody, reportQueryOptions, type ReportScope } from "../../lib/report-query";
export type Scope = ReportScope;
export const reportTabClass =
  "flex-none shrink-0 whitespace-nowrap rounded-none border-b-2 border-transparent px-0 pt-1 pb-4 text-xs [--ui-tabs-trigger-bg-active:transparent] [--ui-tabs-trigger-shadow-active:none] data-[state=active]:border-foreground";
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
export type ReportAdapter = {
  request: (dimension: ReportDimension, options: { limit: number; offset?: number; search?: string; sort?: BreakdownOrder["sort"]; direction?: BreakdownOrder["direction"] }, signal: AbortSignal) => Promise<DimensionReport>;
  assetUrl?: (file: string) => string | undefined;
  locale?: "en" | "zh-CN";
  enabled?: boolean;
  filterable?: boolean;
};
export const ReportPanel = memo(function ReportPanel({
  scope,
  tabs,
  initial,
  onFilter,
  adapter,
}: {
  adapter?: ReportAdapter;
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
  const [portalContainer, setPortalContainer] = useState<HTMLElement | null>(null);
  const hasMapTab = tabs.some((t) => t.id === "map");
  const dimension = (tab === "map" ? "country" : tab) as ReportDimension, card = breakdownCard(dimension);
  // Reuse the 250-row countries response for both the map and the top-9 countries list.
  const limit = dimension === "country" && hasMapTab ? 250 : 9;
  const query = useQuery({
    ...reportQueryOptions<DimensionReport>(client, scope, card.path, [dimension, limit]),
    enabled: adapter?.enabled ?? true,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      adapter ? adapter.request(dimension, { limit }, signal) :
      api<DimensionReport>(`/api/sites/${scope.site.id}${card.path}`, {
        ...reportBody(scope), property: card.property, limit,
      }, undefined, signal),
  });
  const rowsData =
    query.data && dimension === "country" && hasMapTab && query.data.rows.length > 9
      ? { ...query.data, rows: query.data.rows.slice(0, 9), hasMore: true }
      : query.data;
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
    <Suspense fallback={<Skeleton className="mt-4 h-[300px] w-full" />}>
      <LazyWorldMap
        rows={query.data.rows}
        onCountry={(code) => onFilter("country", code)}
      />
    </Suspense>
  ) : (
    <ReportRows data={rowsData!} dimension={dimension} domain={scope.site.publicAccess && scope.site.publicSettings?.hideName ? undefined : scope.site.domain} filterable={adapter ? adapter.filterable !== false : canFilterDimension(scope.site,dimension)} onFilter={onFilter} locale={adapter?.locale} assetUrl={adapter?.assetUrl} />
  );
  return (
    <Card className="min-h-[420px] gap-0 py-0">
      <CardContent className="px-4 py-4 sm:px-5">
        <Tabs value={tab} onValueChange={setTab}>
          <div className="mb-1 flex items-start gap-2 border-b border-border">
            <TabsList className="h-auto min-w-0 flex-1 justify-start gap-4 overflow-x-auto rounded-none bg-transparent p-0 [scrollbar-width:none] sm:gap-5 [&::-webkit-scrollbar]:hidden">
              {tabs
                .filter((t) => !t.id.startsWith("utm_"))
                .map((t) => (
                  <TabsTrigger
                    key={t.id}
                    value={t.id}
                    className={reportTabClass}
                    onMouseEnter={t.id === "map" ? () => void LazyWorldMap.preload().catch(() => {}) : undefined}
                    onFocus={t.id === "map" ? () => void LazyWorldMap.preload().catch(() => {}) : undefined}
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
                      {m.campaigns_dc4fb5({}, { locale: adapter?.locale })} <ChevronDown className="ml-1 size-3" />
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
                        {dimensionLabel(d, adapter?.locale)}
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
              aria-label={m.expand_value_report_352725({p0: dimensionLabel(dimension, adapter?.locale)}, { locale: adapter?.locale })}
              ref={expandTrigger}
              onClick={() => { if (adapter) setPortalContainer(expandTrigger.current?.closest<HTMLElement>(".evumi-root") ?? null); setExpanded(true); }}
            >
              <Maximize className="size-4" />
            </Button>
          </div>
          <TabsContent value={tab} className="mt-0">
            {content}
            <HistoryNote history={query.data?.history} label={dimensionLabel(dimension, adapter?.locale)}/>
          </TabsContent>
        </Tabs>
      </CardContent>
      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent
          portalContainer={portalContainer}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            expandTrigger.current?.focus({ preventScroll: true });
          }}
          className="flex max-h-[90dvh] flex-col gap-4 overflow-hidden sm:max-w-4xl"
        >
          <DialogHeader className="shrink-0">
            <DialogTitle>{dimensionLabel(dimension, adapter?.locale)}</DialogTitle>
            <DialogDescription>
              {scope.site.domain} {m.current_dates_and_filters_1d07ab({}, { locale: adapter?.locale })} </DialogDescription>
          </DialogHeader>
          <ExpandedReport
            key={`${scope.site.id}:${dimension}`}
            scope={scope}
            dimension={dimension}
            adapter={adapter}
            onFilter={(d, v, m) => {
              setExpanded(false);
              onFilter(d, v, m);
            }}
          />
        </DialogContent>
      </Dialog>
    </Card>
  );
});
export function ExpandedReport({
  scope,
  dimension,
  onFilter,
  adapter,
}: {
  adapter?: ReportAdapter;
  scope: Scope;
  dimension: ReportDimension;
  onFilter: (d: ReportDimension, v: string, m?: boolean) => void;
}) {
  const client = useQueryClient();
  const [search, setSearch] = useState(""),
    [offset, setOffset] = useState(0),
    [order, setOrder] = useState<BreakdownOrder>({ sort: "visitors", direction: "desc" }),
    [exportingAll, setExportingAll] = useState(false),
    [exportNote, setExportNote] = useState<{ kind: "error" | "info"; text: string } | null>(null),
    deferred = useDebouncedValue(search, 200),
    limit = 100,
    card = breakdownCard(dimension);
  const canExportAll = !adapter && !scope.site.publicAccess && dimension !== "goal";
  async function exportAllRows() {
    setExportingAll(true);
    setExportNote(null);
    try {
      const response = await fetch(`/api/sites/${scope.site.id}/export/breakdown`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...reportBody(scope),
          dimension,
          search: deferred,
          sort: order.sort,
          direction: order.direction,
        }),
      });
      if (!response.ok) {
        const data = await readJson(response);
        throw new Error(apiErrorMessage(response.status, data));
      }
      const blob = await response.blob();
      const disposition = response.headers.get("content-disposition");
      const filename =
        (disposition && /filename="([^"]+)"/i.exec(disposition)?.[1]) ||
        `evumi-${dimension}.csv`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      if (response.headers.get("x-export-truncated") === "true") {
        const rowsHeader = response.headers.get("x-export-rows");
        setExportNote({
          kind: "info",
          text: m.export_all_csv_truncated({ rows: formatNumber(Number(rowsHeader || 0)) }),
        });
      }
    } catch (error) {
      setExportNote({
        kind: "error",
        text: error instanceof Error ? error.message : m.request_failed_126fbf(),
      });
    } finally {
      setExportingAll(false);
    }
  }
  const options = reportQueryOptions<DimensionReport>(client, scope, `${card.path}/expanded`, [dimension, deferred, offset, order]);
  // Retain rows during search, sort and pagination, but never across sites, dates or filters.
  const context = hashKey(reportQueryOptions(client, scope, `${card.path}/expanded`, [dimension]).queryKey.slice(0, 4));
  const query = useQuery({
    ...options,
    meta: { reportContext: context },
    placeholderData: (previous, previousQuery) => previousQuery?.meta?.reportContext === context ? previous : options.placeholderData(),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      adapter ? adapter.request(dimension, { ...order, search: deferred, offset, limit }, signal) :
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
          aria-label={m.search_report_08e726({}, { locale: adapter?.locale })}
          placeholder={m.search_value_ae41bc({p0: dimensionLabel(dimension, adapter?.locale)}, { locale: adapter?.locale })}
          disabled={!adapter && !canFilterDimension(scope.site,dimension)}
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
          {m.export_this_page_454631({}, { locale: adapter?.locale })} </Button>
        {canExportAll && query.data?.hasMore && (
          <Button
            variant="outline"
            size="sm"
            disabled={exportingAll || query.isFetching || search !== deferred}
            onClick={() => void exportAllRows()}
          >
            <Download className="size-4" />
            {exportingAll
              ? m.lifecycle_export_downloading()
              : m.export_all_csv()}
          </Button>
        )}
      </div>
      {exportNote && (
        <p
          role={exportNote.kind === "error" ? "alert" : "status"}
          className={`shrink-0 text-xs ${exportNote.kind === "error" ? "text-destructive" : "text-muted-foreground"}`}
        >
          {exportNote.text}
        </p>
      )}
      <div className="min-h-40 min-w-0 overflow-auto" aria-busy={query.isFetching || search !== deferred}>
        {query.error ? (
          <ErrorState error={query.error} retry={() => void query.refetch()} />
        ) : query.isPending ? (
          <Skeleton className="h-64" />
        ) : (
          <ReportRows
            expanded
            domain={scope.site.publicAccess && scope.site.publicSettings?.hideName ? undefined : scope.site.domain} filterable={adapter ? adapter.filterable !== false : canFilterDimension(scope.site,dimension)}
            data={query.data}
            dimension={dimension}
            locale={adapter?.locale}
            assetUrl={adapter?.assetUrl}
            order={order}
            onOrderChange={next => { setOrder(next); setOffset(0); }}
            onFilter={onFilter}
          />
        )}
      </div>
      <HistoryNote history={query.data?.history} label={dimensionLabel(dimension, adapter?.locale)}/>
      <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border pt-3">
        <span className="text-xs text-muted-foreground">
          {query.data?.rows.length
            ? `${offset + 1}–${offset + query.data.rows.length}`
            : m.no_matching_data_d23d0e({}, { locale: adapter?.locale })}
        </span>
        <div className="flex gap-2">
          <Button
            variant="ghost"
            size="sm"
            disabled={!offset || query.isFetching || search !== deferred}
            onClick={() => setOffset((v) => Math.max(0, v - limit))}
          >
            {m.previous_c9b9ae({}, { locale: adapter?.locale })} </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={!query.data?.hasMore || query.isFetching || search !== deferred}
            onClick={() => setOffset((v) => v + limit)}
          >
            {m.next_8a8542({}, { locale: adapter?.locale })} </Button>
        </div>
      </div>
    </>
  );
}
