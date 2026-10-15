import { useReportTab } from "../../lib/use-report-tab";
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
import { useQuery } from "@tanstack/react-query";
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
import { ErrorState, formatNumber } from "@evumi/ui";
import { DataTable } from "@evumi/data-table";
import {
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
export type Scope = {
  site: Site;
  start: number;
  end: number;
  filters: ReportFilter[];
  includeImported?: boolean;
  interval?: "minute" | "hour" | "day" | "month";
};
export const reportTabClass =
  "flex-none rounded-none border-b-2 border-transparent px-0 pt-1 pb-4 text-xs [--ui-tabs-trigger-bg-active:transparent] [--ui-tabs-trigger-shadow-active:none] data-[state=active]:border-foreground";
const labels: Record<string, string> = {
  source: "来源",
  goal: "目标",
  channel: "渠道",
  utm_campaign: "广告系列",
  utm_source: "UTM 来源",
  utm_medium: "UTM 媒介",
  utm_content: "UTM 内容",
  utm_term: "UTM 关键词",
  page: "页面",
  entry_page: "入口页面",
  exit_page: "出口页面",
  browser: "浏览器",
  os: "操作系统",
  device: "设备",
  country: "国家",
  region: "地区",
  city: "城市",
  event: "事件",
};
export function dimensionLabel(value: string) {
  return labels[value] || value.replace(/^prop:/, "");
}
const names: Record<string, string> = {
  Direct: "直接访问",
  Referral: "引荐",
  "Organic Search": "自然搜索",
  "Paid Search": "付费搜索",
  "Organic Social": "自然社交",
  "Paid Social": "付费社交",
  Email: "邮件",
  Display: "展示广告",
  Desktop: "桌面",
  Mobile: "手机",
  Tablet: "平板",
};
function displayName(name: string, dimension: string) {
  if (!name || name === "(direct)")
    return dimension === "source"
      ? "直接访问 / 无来源"
      : dimension.startsWith("prop:")
        ? "空字符串"
        : "未知";
  if (name === "(not set)") return "未设置";
  if (dimension === "country" && /^[A-Z]{2}$/.test(name))
    return (
      new Intl.DisplayNames(["zh-CN"], { type: "region" }).of(name) || name
    );
  return names[name] || name;
}
export function ReportRows({
  data,
  dimension,
  onFilter,
}: {
  data: DimensionReport;
  dimension: ReportDimension;
  onFilter: (
    dimension: ReportDimension,
    value: string,
    missing?: boolean,
  ) => void;
}) {
  const max = Math.max(1, ...data.rows.map((r) => r.visitors ?? 0));
  return (
    <DataTable
      ranking
      enableSorting={false}
      data={data.rows}
      label={dimensionLabel(dimension)}
      columns={[
        {
          accessorKey: "name",
          header: dimensionLabel(dimension),
          cell: ({ row }) => (
            <Button
              variant="ghost"
              title={
                row.original.missing
                  ? "未设置"
                  : displayName(row.original.name, dimension)
              }
              className="report-bar relative w-full justify-start gap-2 px-2 font-normal hover:underline"
              style={
                {
                  "--share": `${(100 * (row.original.visitors ?? 0)) / max}%`,
                } as CSSProperties
              }
              onClick={() =>
                onFilter(dimension, row.original.name, row.original.missing)
              }
            >
              {dimension === "source" || dimension === "browser" || dimension === "os" || dimension === "device" ? (
                <BrandIcon kind={dimension} name={row.original.name} />
              ) : dimension === "country" && /^[A-Z]{2}$/.test(row.original.name) ? (
                <span aria-hidden="true" className="inline-flex w-[18px] shrink-0 items-center justify-center">{String.fromCodePoint(...[...row.original.name].map(c => 127397 + c.charCodeAt(0)))}</span>
              ) : null}
              <span className="truncate">
                {row.original.missing
                  ? "未设置"
                  : displayName(row.original.name, dimension)}
              </span>
            </Button>
          ),
        },
        {
          accessorKey: "visitors",
          header: "访客",
          size: dimension.includes("page") ? 130 : 96,
          cell: ({ getValue, row }) => (
            <span
              className="group inline-flex items-center justify-end gap-2"
              title={
                data.totalVisitors && row.original.visitors !== null
                  ? `${((row.original.visitors / data.totalVisitors) * 100).toFixed(1)}%`
                  : undefined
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
      ]}
    />
  );
}
function exportRows(report: DimensionReport) {
  const cell = (v: unknown) => {
    let s = v == null ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return '"' + s.replaceAll('"', '""') + '"';
  };
  const csv = [
    ["name", "visitors", "pageviews", "events"],
    ...report.rows.map((r) => [r.name, r.visitors, r.pageviews, r.events]),
  ]
    .map((r) => r.map(cell).join(","))
    .join("\r\n");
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
  const expandTrigger = useRef<HTMLButtonElement>(null);
  const [tab, setTab] = useReportTab(scope.site.id, tabs[0]!.id, tabs.map(t => t.id), initial || tabs[0]!.id);
  const [expanded, setExpanded] = useState(false);
  const dimension = (tab === "map" ? "country" : tab) as ReportDimension;
  const query = useQuery({
    queryKey: [
      "report",
      scope.site.teamId,
      scope.site.id,
      scope.start,
      scope.end,
      scope.filters,
      scope.includeImported,
      scope.interval,
      dimension,
    ],
    queryFn: () =>
      api<DimensionReport>(`/api/sites/${scope.site.id}/report`, {
        ...scope,
        site: undefined,
        report: "breakdown",
        dimension,
        limit: tab === "map" ? 250 : 9,
      }),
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
    <ReportRows data={query.data} dimension={dimension} onFilter={onFilter} />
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
                      广告系列
                      <ChevronDown className="ml-1 size-3" />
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
              aria-label={`展开${dimensionLabel(dimension)}报表`}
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
              {scope.site.domain} · 当前日期与筛选条件
            </DialogDescription>
          </DialogHeader>
          <ExpandedReport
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
  const [search, setSearch] = useState(""),
    [offset, setOffset] = useState(0),
    deferred = useDeferredValue(search),
    limit = 100;
  const query = useQuery({
    queryKey: [
      "report-expanded",
      scope.site.id,
      scope.start,
      scope.end,
      scope.filters,
      scope.includeImported,
      scope.interval,
      dimension,
      deferred,
      offset,
    ],
    queryFn: () =>
      api<DimensionReport>(`/api/sites/${scope.site.id}/report`, {
        ...scope,
        site: undefined,
        report: "breakdown",
        dimension,
        search: deferred,
        offset,
        limit,
      }),
  });
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-3">
        <Input
          className="min-w-0 flex-1"
          aria-label="搜索报表"
          placeholder={`搜索${dimensionLabel(dimension)}`}
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setOffset(0);
          }}
        />
        <Button
          variant="outline"
          size="sm"
          disabled={!query.data?.rows.length}
          onClick={() => query.data && exportRows(query.data)}
        >
          <Download className="size-4" />
          导出本页
        </Button>
      </div>
      <div className="min-h-40 overflow-y-auto">
        {query.error ? (
          <ErrorState error={query.error} />
        ) : query.isPending ? (
          <Skeleton className="h-64" />
        ) : (
          <ReportRows
            data={query.data}
            dimension={dimension}
            onFilter={onFilter}
          />
        )}
      </div>
      <HistoryNote history={query.data?.history} label={dimensionLabel(dimension)}/>
      <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border pt-3">
        <span className="text-xs text-muted-foreground">
          {query.data?.rows.length
            ? `${offset + 1}–${offset + query.data.rows.length}`
            : "无匹配数据"}
        </span>
        <div className="flex gap-2">
          <Button
            variant="ghost"
            size="sm"
            disabled={!offset || query.isPending}
            onClick={() => setOffset((v) => Math.max(0, v - limit))}
          >
            上一页
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={!query.data?.hasMore || query.isPending}
            onClick={() => setOffset((v) => v + limit)}
          >
            下一页
          </Button>
        </div>
      </div>
    </>
  );
}
