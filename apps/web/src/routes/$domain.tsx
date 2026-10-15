import { BotPage } from "../features/details/bot-page";
import { HistoryNote, mergeHistory } from "../features/reports/history-note";
import { DetailPage, detailTitles } from "../features/details/detail-page";
import { RealtimePage } from "../features/details/realtime-page";
import { SeoPage } from "../features/details/seo-page";
import {
  SiteSettings,
  settingSections,
} from "../features/settings/site-settings";
import { Funnels } from "../features/reports/funnels";
import { Explore } from "../features/reports/explore";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState, type CSSProperties } from "react";
import { Button } from "@evumi/ui/components/button";
import { Card, CardContent } from "@evumi/ui/components/card";
import { Input } from "@evumi/ui/components/input";
import { Label } from "@evumi/ui/components/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@evumi/ui/components/select";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  DropdownMenuSeparator,
  DropdownMenuCheckboxItem,
} from "@evumi/ui/components/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@evumi/ui/components/dialog";
import {
  Tabs,
  TabsList,
  TabsTrigger,
  TabsContent,
} from "@evumi/ui/components/tabs";
import { Skeleton } from "@evumi/ui/components/skeleton";
import {
  TrendChart,
  EmptyState,
  ErrorState,
  formatNumber,
  type TrendPoint,
} from "@evumi/ui";
import { DataTable } from "@evumi/data-table";
import {
  ArrowLeft,
  CalendarDays,
  Check,
  ChevronDown,
  Code2,
  Copy,
  Globe,
  MoreVertical,
  Maximize,
  Plus,
  RefreshCw,
  Settings2,
} from "lucide-react";
import type {
  Site,
  Overview,
  Breakdown,
  SiteSummary,
  HistoryCoverage,
} from "@evumi/shared";
import type { Me } from "../lib/session";
import { ApiError, api } from "../lib/api";
import { authClient } from "@evumi/auth/client";
import {
  validFilters,
  type ReportFilter,
  type ReportDimension,
  type GoalReport,
} from "@evumi/shared";
import {
  ReportPanel,
  ExpandedReport,
  type Scope,
  reportTabClass,
} from "../features/reports/report-panel";
import {
  PropertyReport,
  usePropertyKeys,
} from "../features/reports/property-report";
import { FilterButton, FilterChips } from "../features/reports/filters";
import {
  periods,
  reportRange,
  comparisonRange,
  seriesPoints,
  type DateSelection,
  type Period,
} from "../lib/report-range";
import { DatePicker } from "../features/reports/date-picker";
import { AuthGate, AppFrame } from "../components/app-frame";
export const Route = createFileRoute("/$domain")({
  validateSearch: (
    s: Record<string, unknown>,
  ): DateSelection & {
    view:
      | "settings"
      | "overview"
      | "pages"
      | "events"
      | "sessions"
      | "realtime"
      | "bots"
      | "seo";
    days: number;
    filters?: string;
    panel?: string;
    settingsTab?: string;
    importSource?: "csv" | "ce" | "ga4";
    property?: string;
    google?: string;
    includeImported?: boolean;
  } => ({
    view: [
      "settings",
      "pages",
      "events",
      "sessions",
      "realtime",
      "seo",
      "bots",
    ].includes(String(s.view))
      ? (s.view as
          | "settings"
          | "pages"
          | "events"
          | "sessions"
          | "realtime"
          | "bots"
      | "seo")
      : "overview",
    importSource:
      s.importSource === "ce" || s.importSource === "ga4"
        ? s.importSource
        : "csv",
    settingsTab: settingSections.includes(String(s.settingsTab))
      ? String(s.settingsTab)
      : "general",
    panel: ["goals", "properties", "funnels", "explore", "events"].includes(
      String(s.panel),
    )
      ? String(s.panel)
      : undefined,
    property:
      typeof s.property === "string" ? s.property.slice(0, 200) : undefined,
    includeImported:
      s.includeImported === false || s.includeImported === "false"
        ? false
        : undefined,
    google: s.google === "denied" ? "denied" : undefined,
    days: Number(s.days) || 28,
    period: periods.some((p) => p.id === s.period)
      ? (s.period as Period)
      : s.days === 7
        ? "7d"
        : s.days === 90
          ? "91d"
          : "28d",
    from: typeof s.from === "string" ? s.from : undefined,
    to: typeof s.to === "string" ? s.to : undefined,
    comparison: ["previous_period", "previous_year", "custom"].includes(
      String(s.comparison),
    )
      ? (s.comparison as DateSelection["comparison"])
      : undefined,
    compareFrom: typeof s.compareFrom === "string" ? s.compareFrom : undefined,
    compareTo: typeof s.compareTo === "string" ? s.compareTo : undefined,
    filters: typeof s.filters === "string" ? s.filters : undefined,
  }),
  component: SiteAccess,
});
function SiteAccess() {
  const { domain } = Route.useParams();
  const session = authClient.useSession();
  const access = useQuery({
    queryKey: ["site-access", domain, session.data?.user.id || "anonymous"],
    queryFn: () => api<Site>(`/api/site-access/${encodeURIComponent(domain)}`),
    enabled: !session.isPending && !session.error,
    retry: false,
  });
  const error = session.error || access.error;
  if (error) return <AppFrame>
    {access.error instanceof ApiError && [401, 403, 404].includes(access.error.status)
      ? <EmptyState title="站点不存在或没有访问权限" action={<Button asChild><Link to="/sites">返回站点列表</Link></Button>}>私有站点仅向获得权限的成员开放。请使用有权限的账户登录。</EmptyState>
      : <ErrorState error={new Error(error.message || "暂时无法加载站点")} retry={() => { void session.refetch(); void access.refetch(); }} />}
  </AppFrame>;
  if (session.isPending || !access.data) return <AppFrame><Skeleton className="h-96" /></AppFrame>;
  if (session.data) return <AuthGate>{(me) => <SitePage me={me} site={access.data} />}</AuthGate>;
  return <SitePage me={null} site={access.data} />;
}
function SitePage({ me, site }: { me: Me | null; site: Site }) {
  const { domain } = Route.useParams(),
    search = Route.useSearch(),
    navigate = Route.useNavigate();
  let filters: ReportFilter[] = [];
  try {
    filters = validFilters(search.filters ? JSON.parse(search.filters) : []);
  } catch {}
  const setFilters = (next: ReportFilter[]) => {
    void navigate({
      resetScroll: false,
      search: {
        ...search,
        filters: next.length ? JSON.stringify(next) : undefined,
      },
    });
  };
  if (!site)
    return (
      <AppFrame me={me}>
        <EmptyState
          title="站点不存在或没有访问权限"
          action={
            <Button asChild>
              <Link to="/sites">返回站点列表</Link>
            </Button>
          }
        >
          请选择你有权查看的站点。
        </EmptyState>
      </AppFrame>
    );
  return (
    <AppFrame
      me={me}
      teamId={site.teamId}
      onTeamChange={(team) => {
        void navigate({ to: "/sites", search: { team } });
      }}
    >
      {search.view === "settings" && !site.canEdit ? (
        <EmptyState title="没有站点设置权限">公开分享只提供统计查看权限。</EmptyState>
      ) : search.view === "settings" ? (
        <SiteSettings
          site={site}
          section={search.settingsTab}
          importSource={search.importSource}
          onImport={(importSource) => {
            void navigate({
              search: { ...search, settingsTab: "imports", importSource },
              resetScroll: false,
            });
          }}
          onSection={(settingsTab) => {
            void navigate({
              search: { ...search, settingsTab },
              resetScroll: false,
            });
          }}
          onSiteChanged={(updated) => {
            if (updated.domain === site.domain) return;
            void navigate({
              to: "/$domain",
              params: { domain: updated.domain },
              search,
              resetScroll: false,
            });
          }}
        />
      ) : (
        <>
          <div className="mb-4 flex flex-col items-stretch justify-between gap-1 sm:mb-5 sm:flex-row sm:items-center sm:gap-2">
            <div className="flex min-w-0 items-center justify-between gap-2 sm:justify-start sm:gap-5">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    aria-label={`选择站点：${site.domain}`}
                    className="-ml-2 h-9 min-w-0 gap-2 px-2 text-sm font-semibold sm:-ml-3 sm:max-w-64 sm:px-3 sm:text-base"
                  >
                    <Globe className="size-4 text-muted-foreground" />
                    <span className="truncate">{site.domain}</span>
                    <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-64">
                  {(me?.sites.some((s) => s.id === site.id) ? me.sites : [site])
                    .filter((s) => s.teamId === site.teamId)
                    .map((s) => (
                      <DropdownMenuItem asChild key={s.id}>
                        <Link
                          to="/$domain"
                          params={{ domain: s.domain }}
                          search={search}
                        >
                          <Globe className="size-4" />
                          <span className="flex-1">{s.domain}</span>
                          {s.id === site.id && <Check className="size-4" />}
                        </Link>
                      </DropdownMenuItem>
                    ))}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem asChild>
                    <Link to="/sites">
                      <ArrowLeft />
                      全部站点
                    </Link>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <CurrentVisitors site={site} />
              {site.isDemo ? (
                <span className="hidden text-xs text-muted-foreground sm:inline">
                  演示数据
                </span>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center justify-end gap-1">
              {!["seo", "bots"].includes(search.view) && (
                <FilterButton
                  includeImported={search.includeImported !== false}
                  filters={filters}
                  onChange={setFilters}
                  site={site}
                  selection={{
                    period: search.period,
                    from: search.from,
                    to: search.to,
                    comparison: search.comparison,
                    compareFrom: search.compareFrom,
                    compareTo: search.compareTo,
                  }}
                />
              )}
              {search.view !== "realtime" && (
                <DatePicker
                  value={search}
                  timezone={
                    search.view === "seo"
                      ? "America/Los_Angeles"
                      : site.timezone
                  }
                  allowComparison={search.view === "overview"}
                  calendarOnly={search.view === "seo"}
                  onChange={(value) => {
                    void navigate({
                      search: { ...search, ...value },
                      resetScroll: false,
                    });
                  }}
                />
              )}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-9"
                    aria-label="更多"
                  >
                    <MoreVertical className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    onSelect={() =>
                      void navigate({ search: { ...search, view: "overview" } })
                    }
                  >
                    统计概览
                  </DropdownMenuItem>
                  {Object.entries({...detailTitles,bots:"机器人流量"}).map(([view, title]) => (
                    <DropdownMenuItem
                      key={view}
                      onSelect={() =>
                        void navigate({
                          search: {
                            ...search,
                            view: view as keyof typeof detailTitles | "bots",
                          },
                        })
                      }
                    >
                      {title}
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuSeparator />
                  {search.view === "overview" && (
                    <DropdownMenuCheckboxItem
                      checked={search.includeImported !== false}
                      onCheckedChange={(checked) =>
                        void navigate({
                          search: {
                            ...search,
                            includeImported: checked ? undefined : false,
                          },
                          resetScroll: false,
                        })
                      }
                    >
                      包含导入历史
                    </DropdownMenuCheckboxItem>
                  )}
                  {site.canEdit && <DropdownMenuItem
                    onSelect={() => {
                      void navigate({
                        search: { ...search, view: "settings" },
                      });
                    }}
                  >
                    <Settings2 />
                    站点设置
                  </DropdownMenuItem>}
                  <DropdownMenuItem asChild>
                    <Link to="/sites">
                      <ArrowLeft />
                      返回站点列表
                    </Link>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
          {!["seo", "bots"].includes(search.view) && (
            <FilterChips
              includeImported={search.includeImported !== false}
              filters={filters}
              onChange={setFilters}
              site={site}
              selection={{
                period: search.period,
                from: search.from,
                to: search.to,
                comparison: search.comparison,
                compareFrom: search.compareFrom,
                compareTo: search.compareTo,
              }}
            />
          )}
          {search.view === "bots" ? (<BotPage key={site.id+JSON.stringify([search.period,search.from,search.to])} site={site} selection={search}/>) : search.view === "seo" ? (
            <SeoPage
              site={site}
              selection={search}
              authorizationDenied={search.google === "denied"}
            />
          ) : search.view === "realtime" ? (
            <RealtimePage
              site={site}
              filters={filters}
              onFilter={(dimension, value) =>
                setFilters([
                  ...filters.filter((f) => f.dimension !== dimension),
                  { dimension, operator: "is", values: [value] },
                ])
              }
            />
          ) : ["pages", "events", "sessions"].includes(search.view) ? (
            <DetailPage
              key={
                site.id +
                search.view +
                JSON.stringify([search.period, search.from, search.to, filters])
              }
              site={site}
              kind={search.view as "pages" | "events" | "sessions"}
              selection={search}
              filters={filters}
            />
          ) : (
            <Analytics
              key={site.id}
              site={site}
              includeImported={search.includeImported !== false}
              selection={{
                period: search.period,
                from: search.from,
                to: search.to,
                comparison: search.comparison,
                compareFrom: search.compareFrom,
                compareTo: search.compareTo,
              }}
              filters={filters}
              onFilter={(dimension, value, missing) =>
                setFilters([
                  ...filters
                    .filter((f) => f.dimension !== dimension)
                    .slice(0, 11),
                  {
                    dimension,
                    operator: missing ? "is_not_set" : "is",
                    values: missing ? [] : [value],
                  },
                ])
              }
            />
          )}
        </>
      )}
    </AppFrame>
  );
}
function CurrentVisitors({ site }: { site: Site }) {
  const query = useQuery({
    queryKey: ["site-summary", site.teamId, site.id],
    queryFn: () => api<SiteSummary>(`/api/sites/${site.id}/summary`),
    refetchInterval: 10000,
  });
  if (!query.data) return null;
  return (
    <span
      title={`${query.data.currentVisitors} 位当前访客`}
      className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
    >
      <span
        className={`size-1.5 rounded-full ${query.data.currentVisitors ? "bg-success" : "bg-muted-foreground/50"}`}
      />
      {query.data.currentVisitors}
      <span className="hidden sm:inline">位当前访客</span>
    </span>
  );
}
function formatDuration(seconds: number) {
  const whole = Math.round(seconds),
    minutes = Math.floor(whole / 60);
  return `${minutes}:${String(whole % 60).padStart(2, "0")}`;
}
function Analytics({
  includeImported,
  site,
  selection,
  filters,
  onFilter,
}: {
  site: Site;
  selection: DateSelection;
  includeImported: boolean;
  filters: ReportFilter[];
  onFilter: (
    dimension: ReportDimension,
    value: string,
    missing?: boolean,
  ) => void;
}) {
  const [metric, setMetric] = useState<
    | "visitors"
    | "visits"
    | "pageviews"
    | "viewsPerVisit"
    | "bounceRate"
    | "visitDuration"
  >("visitors");
  const query = useQuery({
    queryKey: [
      "overview",
      site.teamId,
      site.id,
      site.timezone,
      selection,
      includeImported,
      filters,
    ],
    queryFn: async () => {
      const range = reportRange(selection, Date.now(), site.timezone);
      const data = await api<Overview>(`/api/sites/${site.id}/report`, {
        report: "overview",
        includeImported,
        ...range,
        filters,
      });
      if (selection.period === "all")
        range.start = data.firstEvent ?? range.end - 86400000;
      const compare = comparisonRange(selection, range, site.timezone);
      if (compare) compare.interval = range.interval;
      const previous = compare
        ? await api<Overview>(`/api/sites/${site.id}/report`, {
            report: "overview",
            includeImported,
            ...compare,
            filters,
          })
        : undefined;
      return { ...data, range, previous, compare };
    },
    refetchInterval: selection.period === "realtime" ? 5000 : 30000,
  });
  if (query.isPending)
    return (
      <div className="grid min-w-0 grid-cols-1 gap-6">
        <Skeleton className="h-96 w-full" />
        <div className="grid grid-cols-2 gap-6">
          <Skeleton className="h-64" />
          <Skeleton className="h-64" />
        </div>
      </div>
    );
  if (query.error)
    return (
      <ErrorState
        error={query.error}
        retry={() => {
          void query.refetch();
        }}
      />
    );
  const data = query.data,
    empty = {
      visitors: 0,
      pageviews: 0,
      visits: 0,
      viewsPerVisit: null,
      bounceRate: null,
      visitDuration: null,
    },
    series = seriesPoints(data.series, data.range, site.timezone, empty),
    previousSeries =
      data.previous && data.compare
        ? seriesPoints(data.previous.series, data.compare, site.timezone, empty)
        : undefined;
  const scope: Scope = {
    site,
    start: data.range.start,
    end: data.range.end,
    includeImported,
    interval: data.range.interval,
    filters,
  };
  const metrics = [
    {
      id: "visitors",
      label: "独立访客",
      value:
        data.visitors === null
          ? "—"
          : new Intl.NumberFormat("zh-CN", {
              notation: "compact",
              maximumFractionDigits: 1,
            }).format(data.visitors),
    },
    {
      id: "visits",
      label: "访问次数",
      value:
        data.visits === null
          ? "—"
          : new Intl.NumberFormat("zh-CN", {
              notation: "compact",
              maximumFractionDigits: 1,
            }).format(data.visits),
    },
    {
      id: "pageviews",
      label: "页面浏览量",
      value:
        data.pageviews === null
          ? "—"
          : new Intl.NumberFormat("zh-CN", {
              notation: "compact",
              maximumFractionDigits: 1,
            }).format(data.pageviews),
    },
    {
      id: "viewsPerVisit",
      label: "每次访问页数",
      value:
        data.visits && data.pageviews !== null
          ? (data.pageviews / data.visits).toFixed(2)
          : "—",
    },
    {
      id: "bounceRate",
      label: "跳出率",
      value: data.bounceRate === null ? "—" : `${data.bounceRate.toFixed(1)}%`,
    },
    {
      id: "visitDuration",
      label: "访问时长",
      value:
        data.visitDuration === null ? "—" : formatDuration(data.visitDuration),
    },
  ];
  return (
    <div className="grid min-w-0 grid-cols-1 gap-6">
      <Card className="gap-0 overflow-hidden py-0">
        <div className="grid grid-cols-2 gap-y-4 px-2 pt-2 pb-6 lg:grid-cols-6">
          {metrics.map((m, i) => (
            <div
              key={m.id}
              className={`${i % 2 === 1 ? "border-l" : "lg:border-l"} ${i === 0 ? "lg:border-l-0" : ""} border-border min-w-0 px-2`}
            >
              <Button
                variant="ghost"
                aria-pressed={metric === m.id}
                className={`h-auto w-full min-w-0 flex-col items-start gap-1 rounded-md px-2 py-2 ${metric === m.id ? "bg-muted" : ""}`}
                onClick={() => setMetric(m.id as typeof metric)}
              >
                <span className="whitespace-nowrap text-xs font-medium text-muted-foreground">
                  {m.label}
                </span>
                <strong className="text-xl leading-7 font-semibold tabular-nums sm:text-2xl">
                  {m.value}
                </strong>
                {data.previous && (
                  <MetricChange
                    current={
                      m.id === "viewsPerVisit"
                        ? data.visits && data.pageviews !== null
                          ? data.pageviews / data.visits
                          : null
                        : (data[m.id as keyof Overview] as number | null)
                    }
                    previous={
                      m.id === "viewsPerVisit"
                        ? data.previous.visits &&
                          data.previous.pageviews !== null
                          ? data.previous.pageviews / data.previous.visits
                          : null
                        : (data.previous[m.id as keyof Overview] as
                            | number
                            | null)
                    }
                    reverse={m.id === "bounceRate"}
                  />
                )}
              </Button>
            </div>
          ))}
        </div>
        <TrendChart
          data={series.map((point, i) => ({
            ...point,
            comparison: previousSeries?.[i]?.[metric] ?? null,
          }))}
          metric={metric}
          timezone={site.timezone}
          interval={data.range.interval}
          comparing={!!data.previous}
        />
        <div className="px-4 pb-2">
          <HistoryNote history={data.history} label="概览数据来源" />
          {data.previous && (
            <HistoryNote
              history={data.previous.history}
              label="对比周期数据来源"
            />
          )}
        </div>
        {data.compare && (
          <p className="px-5 pb-4 text-xs text-muted-foreground">
            对比{" "}
            {new Date(data.compare.start).toLocaleDateString("zh-CN", {
              timeZone: site.timezone,
            })}{" "}
            –{" "}
            {new Date(data.compare.end - 1).toLocaleDateString("zh-CN", {
              timeZone: site.timezone,
            })}{" "}
            ·{" "}
            <span className="inline-block w-5 border-t border-dashed border-muted-foreground" />{" "}
            虚线为对比周期
          </p>
        )}
      </Card>
      <div className="grid min-w-0 grid-cols-1 items-stretch gap-6 md:grid-cols-2">
        <ReportPanel
          scope={scope}
          initial="source"
          onFilter={onFilter}
          tabs={[
            { id: "channel", label: "渠道" },
            { id: "source", label: "来源" },
            { id: "utm_campaign", label: "广告系列" },
            { id: "utm_source", label: "UTM 来源" },
            { id: "utm_medium", label: "UTM 媒介" },
          ]}
        />
        <ReportPanel
          scope={scope}
          onFilter={onFilter}
          tabs={[
            { id: "page", label: "热门页面" },
            { id: "entry_page", label: "入口页面" },
            { id: "exit_page", label: "出口页面" },
          ]}
        />
        <ReportPanel
          scope={scope}
          onFilter={onFilter}
          tabs={[
            { id: "map", label: "地图" },
            { id: "country", label: "国家" },
            { id: "region", label: "地区" },
            { id: "city", label: "城市" },
          ]}
        />
        <ReportPanel
          scope={scope}
          onFilter={onFilter}
          tabs={[
            { id: "browser", label: "浏览器" },
            { id: "os", label: "操作系统" },
            { id: "device", label: "设备" },
          ]}
        />
      </div>
      <Conversions
        scope={scope}
        eventHistory={data.breakdownHistory?.eventNames}
        hasHistory={
          !!(data.history?.included.length || data.history?.excluded.length)
        }
        rows={data.eventNames}
        onFilter={onFilter}
      />

      {!data.watermark && site.canEdit && (
        <div className="flex flex-wrap items-center justify-between gap-3 px-1 text-sm text-muted-foreground">
          <p>尚未收到事件，请完成统计脚本安装。</p>
          <Button asChild variant="outline">
            <Link
              to="/$domain"
              params={{ domain: site.domain }}
              search={{ view: "settings", days: 28, ...selection }}
            >
              <Code2 />
              安装脚本
            </Link>
          </Button>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-muted-foreground">
        <span>时区：{site.timezone}</span>
        <Button
          variant="ghost"
          size="sm"
          className="gap-1.5 text-xs text-muted-foreground"
          onClick={() => {
            void query.refetch();
          }}
        >
          <RefreshCw className="size-3" />
          {data.watermark
            ? `最新事件 ${new Date(data.watermark).toLocaleTimeString("zh-CN", { timeZone: site.timezone, hour: "2-digit", minute: "2-digit" })}`
            : "刷新统计"}
        </Button>
      </div>
    </div>
  );
}
function Conversions({
  eventHistory,
  hasHistory,
  scope,
  rows,
  onFilter,
}: {
  scope: Scope;
  rows: Breakdown[];
  eventHistory?: HistoryCoverage;
  hasHistory: boolean;
  onFilter: (d: ReportDimension, value: string, missing?: boolean) => void;
}) {
  const search = Route.useSearch(),
    navigate = Route.useNavigate();
  const [expanded, setExpanded] = useState(false);
  const properties = usePropertyKeys(scope);
  const property = properties.data?.includes(search.property || "")
    ? search.property
    : properties.data?.[0];
  return (
    <Card className="gap-0 py-0">
      <CardContent className="px-4 py-4 sm:px-5">
        <Tabs
          value={search.panel || "goals"}
          onValueChange={(panel) => {
            void navigate({ search: { ...search, panel }, resetScroll: false });
          }}
        >
          <div className="mb-2 flex items-start gap-2 border-b border-border">
            <TabsList className="h-auto min-w-0 flex-1 justify-start gap-5 overflow-x-auto rounded-none bg-transparent p-0">
              <TabsTrigger value="goals" className={reportTabClass}>
                目标
              </TabsTrigger>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <TabsTrigger
                    value="properties"
                    className={reportTabClass}
                    aria-label="选择属性"
                  >
                    属性 <ChevronDown className="ml-1 size-3" />
                  </TabsTrigger>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="start"
                  className="max-h-72 overflow-y-auto"
                >
                  {properties.data?.map((key) => (
                    <DropdownMenuItem
                      key={key}
                      onSelect={() => {
                        void navigate({
                          search: {
                            ...search,
                            panel: "properties",
                            property: key,
                          },
                          resetScroll: false,
                        });
                      }}
                    >
                      <span className="flex-1">{key}</span>
                      {property === key && <Check className="size-4" />}
                    </DropdownMenuItem>
                  ))}
                  {!properties.data?.length && (
                    <DropdownMenuItem disabled>
                      {properties.isPending ? "正在加载属性…" : "暂无属性"}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
              <TabsTrigger value="funnels" className={reportTabClass}>
                漏斗
              </TabsTrigger>
              <TabsTrigger value="explore" className={reportTabClass}>
                探索
              </TabsTrigger>
              <TabsTrigger value="events" className={reportTabClass}>
                自定义事件
              </TabsTrigger>
            </TabsList>
            {scope.site.canEdit !== false && (
              <Button
                variant="ghost"
                size="icon"
                className="-mt-1 size-8 text-muted-foreground"
                aria-label="配置转化目标和属性"
                onClick={() => {
                  void navigate({
                    search: {
                      ...search,
                      view: "settings",
                      settingsTab:
                        search.panel === "properties" ? "properties" : "goals",
                    },
                  });
                }}
              >
                <Settings2 className="size-4" />
              </Button>
            )}
            {["goals", "properties"].includes(search.panel || "goals") && (
              <Button
                variant="ghost"
                size="icon"
                className="-mt-1 size-8 text-muted-foreground"
                aria-label={
                  search.panel === "properties"
                    ? "展开属性报表"
                    : "展开目标报表"
                }
                onClick={() => setExpanded(true)}
              >
                <Maximize className="size-4" />
              </Button>
            )}
          </div>
          <TabsContent value="events">
            <DataTable
              ranking
              enableSorting={false}
              data={rows}
              label="自定义事件"
              columns={[
                { accessorKey: "name", header: "事件名称" },
                {
                  accessorKey: "visitors",
                  header: "访客",
                  cell: ({ getValue }) => formatNumber(getValue()),
                },
                {
                  accessorKey: "events",
                  header: "完成次数",
                  cell: ({ getValue }) => formatNumber(getValue()),
                },
              ]}
            />
            <HistoryNote history={eventHistory} label="自定义事件数据来源" />
          </TabsContent>
          <TabsContent value="funnels">
            {hasHistory && (
              <p className="mb-3 text-xs leading-5 text-muted-foreground">
                漏斗仅统计采集的原始事件。导入的每日汇总不包含事件顺序，因此未计入。
              </p>
            )}
            <Funnels scope={scope} />
          </TabsContent>
          <TabsContent value="explore">
            {hasHistory && (
              <p className="mb-3 text-xs leading-5 text-muted-foreground">
                路径探索仅统计采集的原始事件。导入的每日汇总无法还原访问路径。
              </p>
            )}
            <Explore scope={scope} />
          </TabsContent>
          <TabsContent value="properties">
            <PropertyReport scope={scope} name={property} onFilter={onFilter} />
          </TabsContent>
          <TabsContent value="goals">
            <Goals scope={scope} onFilter={onFilter} />
          </TabsContent>
        </Tabs>
        <Dialog open={expanded} onOpenChange={setExpanded}>
          <DialogContent className="flex max-h-[90dvh] flex-col overflow-auto sm:max-w-4xl">
            <DialogHeader>
              <DialogTitle>
                {search.panel === "properties" ? property : "转化目标"}
              </DialogTitle>
              <DialogDescription>
                {scope.site.domain} · 当前日期与筛选条件
              </DialogDescription>
            </DialogHeader>
            {search.panel === "properties" && property ? (
              <ExpandedReport
                key={property}
                scope={scope}
                dimension={`prop:${property}`}
                onFilter={(d, v, m) => {
                  setExpanded(false);
                  onFilter(d, v, m);
                }}
              />
            ) : (
              <Goals
                scope={scope}
                expanded
                onFilter={(d, v) => {
                  setExpanded(false);
                  onFilter(d, v);
                }}
              />
            )}
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  );
}
function Goals({
  scope,
  onFilter,
  expanded = false,
}: {
  scope: Scope;
  onFilter: (dimension: ReportDimension, value: string) => void;
  expanded?: boolean;
}) {
  const query = useQuery({
    queryKey: [
      "goals",
      scope.site.teamId,
      scope.site.id,
      scope.start,
      scope.end,
      scope.filters,
      scope.includeImported,
      scope.interval,
    ],
    queryFn: () =>
      api<GoalReport[]>(`/api/sites/${scope.site.id}/report`, {
        report: "goals",
        includeImported: scope.includeImported,
        interval: scope.interval,
        start: scope.start,
        end: scope.end,
        filters: scope.filters,
      }),
  });
  if (query.error) return <ErrorState error={query.error} />;
  if (query.isPending) return <Skeleton className="h-48" />;
  const ranked = [...query.data].sort(
      (a, b) => (b.visitors ?? -1) - (a.visitors ?? -1),
    ),
    max = Math.max(1, ...ranked.map((g) => g.visitors ?? 0));
  return (
    <>
      <DataTable
        ranking
        enableSorting={expanded}
        data={expanded ? ranked : ranked.slice(0, 9)}
        label="转化目标"
        empty="还没有目标，请在站点设置中添加。"
        columns={[
          {
            accessorKey: "name",
            header: "目标",
            cell: ({ row }) => (
              <Button
                variant="ghost"
                className="report-bar h-8 min-h-8 w-full justify-start px-2 font-normal hover:underline"
                style={
                  {
                    "--share": `${(100 * (row.original.visitors ?? 0)) / max}%`,
                  } as CSSProperties
                }
                onClick={() => onFilter("goal", row.original.id)}
              >
                <span className="truncate">{row.original.name}</span>
              </Button>
            ),
          },
          {
            accessorKey: "visitors",
            header: "独立转化",
            size: 88,
            cell: ({ getValue }) => formatNumber(getValue()),
          },
          {
            accessorKey: "events",
            header: "总次数",
            size: 88,
            cell: ({ getValue }) => formatNumber(getValue()),
          },
          {
            accessorKey: "rate",
            header: "转化率",
            size: 88,
            cell: ({ getValue }) =>
              getValue() === null ? "—" : Number(getValue()).toFixed(1) + "%",
          },
        ]}
      />
      {query.data.some((g) => g.scrollThreshold !== undefined) && (
        <p className="mt-3 text-xs text-muted-foreground">
          滚动目标按访客去重，多次滚动不累加为总次数。
        </p>
      )}
      <HistoryNote
        history={mergeHistory(query.data.map((g) => g.history))}
        label="目标数据来源"
      />
    </>
  );
}

function MetricChange({
  current,
  previous,
  reverse,
}: {
  current: number | null;
  previous: number | null;
  reverse: boolean;
}) {
  if (current === null || previous === null || previous === 0)
    return (
      <span className="text-xs text-muted-foreground">
        {previous === 0 && current ? "无可比数据" : "—"}
      </span>
    );
  const change = ((current - previous) / previous) * 100;
  return (
    <span
      className={`text-xs tabular-nums ${change === 0 ? "text-muted-foreground" : change > 0 !== reverse ? "text-success" : "text-destructive"}`}
    >
      {change > 0 ? "↑" : change < 0 ? "↓" : "→"} {Math.abs(change).toFixed(1)}%
    </span>
  );
}
