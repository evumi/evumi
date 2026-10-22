import { teamSitesLocation, exploreSitesLocation, directoryPreference, rememberDirectory } from "../lib/team-sites";
import { canViewSection, canFilterDimension, siteRouteKey } from "@evumi/shared";
import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import { reportBody, reportQueryOptions, reportRefreshWindow, siteReportQuery } from "../lib/report-query";
import { BotPage } from "../features/details/bot-page";
import { HistoryNote, mergeHistory } from "../features/reports/history-note";
import { DetailPage, detailTitles } from "../features/details/detail-page";
import { RealtimePage } from "../features/details/realtime-page";
import { SeoPage } from "../features/details/seo-page";
import { SiteSettings } from "../features/settings/site-settings";
import { Funnels } from "../features/reports/funnels";
import { Explore } from "../features/reports/explore";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { compactSiteSearch, type SiteSearch } from "../lib/site-search";
import { importLocation, siteReportLocation, type SiteView } from "../lib/site-routes";
import { QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient, useIsFetching } from "@tanstack/react-query";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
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
  DropdownMenuLabel,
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
  formatExactNumber,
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
  BarChart3,
  Layers,
  ListFilter,
  Users,
  Radio,
  Search,
  Bot,
  History,
  Maximize,
  Plus,
  RefreshCw,
  Settings2,
  Eye,
} from "lucide-react";
import type {
  Site,
  OverviewCard,
  DimensionReport,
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
  reportRange,
  seriesPoints,
  type DateSelection,
} from "../lib/report-range";
import { metricComparisonRange } from "../lib/metric-comparison";
import { MetricChange } from "./reports/metric-change";
import { DatePicker } from "../features/reports/date-picker";
import { AuthGate, AppFrame } from "../components/app-frame";
export function SiteScreen({ view = "overview", section = "general", source = "csv" }: { view?: SiteView; section?: string; source?: "csv" | "ce" | "ga4" }) {
  const { domain, publicSiteId } = useParams({ strict: false }) as { domain?: string; publicSiteId?: string };
  const accessKey = publicSiteId ? `share/${publicSiteId}` : domain!;
  const session = authClient.useSession();
  const access = useQuery({
    queryKey: ["site-access", accessKey, session.data?.user.id || "anonymous"],
    queryFn: () => api<Site>(publicSiteId ? `/api/share-access/${encodeURIComponent(publicSiteId)}` : `/api/site-access/${encodeURIComponent(domain!)}`),
    enabled: !session.isPending && !session.error,
    retry: false, refetchInterval: 15000,
  });
  const error = session.error || access.error;
  if (error) return <AppFrame>
    {access.error instanceof ApiError && [401, 403, 404].includes(access.error.status)
      ? <EmptyState title={m.site_not_found_or_access_67525f()} action={<Button asChild><Link to="/sites">{m.back_to_sites_bb182f()}</Link></Button>}>{m.private_sites_are_available_only_d917bf()}</EmptyState>
      : <ErrorState error={new Error(error.message || m.could_not_load_the_site_e2e104())} retry={() => { void session.refetch(); void access.refetch(); }} />}
  </AppFrame>;
  if (!access.data) return <AppFrame><Skeleton className="h-96" /></AppFrame>;
  const render = (me: Me | null) => {
    const page = <SitePage me={me} site={access.data!} view={view} section={section} source={source} />;
    return access.data!.publicAccess ? <PublicReportCache key={JSON.stringify([access.data!.id, session.data?.user.id, access.data!.publicSettings])}>{page}</PublicReportCache> : page;
  };
  if (session.data) return <AuthGate>{render}</AuthGate>;
  return render(null);
}
// Anonymous/unauthorized views never reuse a member's report cache, even when
// a session expires, membership is revoked, or sharing settings change.
function PublicReportCache({ children }: { children: ReactNode }) {
  const parent = useQueryClient();
  const [client] = useState(() => new QueryClient({defaultOptions:parent.getDefaultOptions()}));
  useEffect(() => () => client.clear(), [client]);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function SitePage({ me, site, view, section, source }: { me: Me | null; site: Site; view: SiteView; section: string; source: "csv" | "ce" | "ga4" }) {
  const search = useSearch({ strict: false }) as SiteSearch;
  const navigate = useNavigate();
  const { domain, publicSiteId } = useParams({strict:false}) as {domain?:string;publicSiteId?:string};
  const currentRoute = publicSiteId ? `share/${publicSiteId}` : domain;
  const team = me?.teams.find(t => t.id === site.teamId);
  const backToSites = team ? teamSitesLocation(team) : exploreSitesLocation();
  useEffect(() => {
    if (me && team) rememberDirectory(me.user.id, team.id, !!directoryPreference(me.user.id).explore);
  }, [me?.user.id, team?.id]);
  useEffect(() => {
    if (!site.publicAccess || currentRoute === siteRouteKey(site)) return;
    void navigate({...siteReportLocation(site, view),search:compactSiteSearch(search,view),replace:true});
  }, [site.publicAccess, site.routeKey, currentRoute, view, navigate]);
  const updateSearch = (next: Partial<SiteSearch>) => navigate({
    ...siteReportLocation(site, view),
    search: compactSiteSearch(next, view), resetScroll: false,
  });
  let filters: ReportFilter[] = [];
  try {
    filters = validFilters(search.filters ? JSON.parse(search.filters) : []);
  } catch {}
  filters = filters.filter(f => canFilterDimension(site, f.dimension));
  const setFilters = (next: ReportFilter[]) => {
    void updateSearch({ ...search, filters: next.length ? JSON.stringify(next) : undefined });
  };
  if (!site)
    return (
      <AppFrame me={me}>
        <EmptyState
          title={m.site_not_found_or_access_67525f()}
          action={
            <Button asChild>
              <Link to="/sites">{m.back_to_sites_bb182f()}</Link>
            </Button>
          }
        >
          {m.choose_a_site_you_have_fcb716()} </EmptyState>
      </AppFrame>
    );
  return (
    <AppFrame
      me={me}
      teamId={site.teamId}
      onTeamChange={(team) => {
        void navigate(teamSitesLocation(me?.teams.find(t => t.id === team)));
      }}
    >
      {view === "settings" && !site.canEdit ? (
        <EmptyState title={m.no_permission_to_manage_this_a483a7()}>{m.public_sharing_provides_read_only_81e89b()}</EmptyState>
      ) : view === "settings" ? (
        <SiteSettings
          site={site}
          section={section}
          importSource={source}
          onImport={(importSource) => {
            void navigate({
              ...importLocation(site.domain, importSource),
              resetScroll: false,
            });
          }}
          onSection={(settingsTab) => {
            void navigate({
              to: "/$domain/settings/$section", params: { domain: siteRouteKey(site), section: settingsTab }, search: {},
              resetScroll: false,
            });
          }}
          onSiteChanged={(updated) => {
            if (updated.domain === site.domain) return;
            void navigate({
              to: "/$domain/settings/$section",
              params: { domain: updated.domain, section },
              search: {},
              resetScroll: false,
            });
          }}
        />
      ) : (
        <>
          <div className="mb-4 flex min-w-0 items-center justify-between gap-1 sm:mb-5 sm:gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-1 sm:gap-5">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    aria-label={m.choose_site_value_cc83ba({p0: site.domain})}
                    className="-ml-1 h-9 min-w-0 max-w-full shrink gap-1 px-1 text-sm font-semibold sm:-ml-3 sm:max-w-64 sm:gap-2 sm:px-3 sm:text-base"
                  >
                    <Globe className="hidden size-4 text-muted-foreground min-[380px]:block" />
                    <span className="truncate" title={site.domain}>{site.domain}</span>
                    <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="evumi-nav-menu">
                  <DropdownMenuLabel>{m.all_sites_70662a()}</DropdownMenuLabel>
                  {(me?.sites.some((s) => s.id === site.id) ? me.sites : [site])
                    .filter((s) => s.teamId === site.teamId)
                    .map((s) => (
                      <DropdownMenuItem asChild key={s.id} className="evumi-menu-row" data-current={s.id===site.id}>
                        <Link
                          {...siteReportLocation(s)}
                          aria-current={s.id===site.id?"page":undefined}
                          search={{}}
                        >
                          <Globe className="size-4" />
                          <span className="truncate" title={s.domain}>{s.domain}</span>
                          {s.id === site.id ? <Check className="size-4 text-primary" /> : <span/>}
                        </Link>
                      </DropdownMenuItem>
                    ))}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem asChild className="evumi-menu-row">
                    <Link {...backToSites}>
                      <ArrowLeft />
                      {team ? m.team_sites_label() : m.explore_sites_title()} </Link>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              {(!site.publicAccess || site.publicSettings?.sections.realtime) && <CurrentVisitors site={site} />}
              {site.isDemo ? (
                <span className="hidden text-xs text-muted-foreground sm:inline">
                  {m.demo_data_a646e0()} </span>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center justify-end gap-0 sm:gap-1">
              {!["seo", "bots"].includes(view) && (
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
              {view !== "realtime" && (
                <DatePicker
                  value={search}
                  timezone={
                    view === "seo"
                      ? "America/Los_Angeles"
                      : site.timezone
                  }
                  allowComparison={view === "overview"}
                  calendarOnly={view === "seo"}
                  onChange={(value) => {
                    void updateSearch({ ...search, ...value });
                  }}
                />
              )}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="36" className="max-w-24 gap-1 px-1.5 min-[380px]:max-w-40 sm:max-w-none sm:gap-2 sm:px-2.5" aria-label={m.switch_report_currently_value_b668c5({p0: view === 'overview' ? m.overview_b1ce57() : view === 'bots' ? m.bot_traffic_a5e738() : detailTitles[view as keyof typeof detailTitles] || m.overview_b1ce57()})}>
                    <span className="truncate">{view === 'overview' ? m.overview_b1ce57() : view === 'bots' ? m.bot_traffic_a5e738() : detailTitles[view as keyof typeof detailTitles] || m.overview_b1ce57()}</span>
                    <ChevronDown className="size-4 text-muted-foreground" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="evumi-nav-menu">
                  <DropdownMenuLabel className="px-2.5 py-1.5 text-xs font-normal normal-case tracking-normal">{m.analytics_reports_c5ffc4()}</DropdownMenuLabel>
                  {[
                    {key:'overview', title:m.overview_b1ce57(), icon:BarChart3},
                    {key:'pages', title:m.pages_452c7b(), icon:Layers},
                    {key:'events', title:m.events_c56020(), icon:ListFilter},
                    {key:'sessions', title:m.sessions_a63280(), icon:Users},
                    {key:'realtime', title:m.realtime_c69ec2(), icon:Radio},
                    {key:'seo', title:'SEO', icon:Search},
                    {key:'bots', title:m.bot_traffic_a5e738(), icon:Bot},
                  ].filter(({key}) => canViewSection(site,key)).map(({key,title,icon:Icon}) => (
                    <DropdownMenuItem key={key} asChild className="grid min-h-11 grid-cols-[16px_minmax(0,1fr)_16px] items-center gap-2 rounded-sm px-2.5 py-1.5 font-normal sm:min-h-9 data-[current=true]:bg-muted data-[current=true]:font-medium" data-current={view===key}>
                      <Link {...siteReportLocation(site, key)} search={compactSiteSearch(search,key as SiteView)} aria-current={view===key?'page':undefined}>
                        <Icon className="size-4"/><span className="leading-5">{title}</span>{view===key?<Check className="size-4 text-primary"/>:<span/>}
                      </Link>
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuSeparator />
                  {view === "overview" && (
                    <DropdownMenuCheckboxItem className="grid min-h-11 grid-cols-[16px_minmax(0,1fr)_16px] items-center gap-2 rounded-sm px-2.5 py-1.5 sm:min-h-9 [&>span:first-child]:hidden" checked={search.includeImported !== false}
                      onCheckedChange={(checked) => void updateSearch({ ...search, includeImported: checked ? undefined : false })}>
                      <History className="size-4 text-muted-foreground"/><span className="leading-5">{m.include_imported_history_f00556()}</span>{search.includeImported!==false?<Check className="size-4 text-primary"/>:<span/>}
                    </DropdownMenuCheckboxItem>
                  )}
                  {site.canManage && <DropdownMenuItem asChild className="evumi-menu-row">
                    <Link to="/$domain/settings/$section" params={{domain:siteRouteKey(site),section:'visibility'}} search={{}}><Eye className="size-4"/><span>{m.public_settings_title()}</span><span/></Link>
                  </DropdownMenuItem>}
                  {site.canEdit && <DropdownMenuItem asChild className="grid min-h-11 grid-cols-[16px_minmax(0,1fr)_16px] items-center gap-2 rounded-sm px-2.5 py-1.5 font-normal sm:min-h-9">
                    <Link to="/$domain/settings/$section" params={{domain:siteRouteKey(site),section:'general'}} search={{}}><Settings2 className="size-4"/><span className="leading-5">{m.site_settings_f0cac3()}</span><span/></Link>
                  </DropdownMenuItem>}
                  <DropdownMenuItem asChild className="grid min-h-11 grid-cols-[16px_minmax(0,1fr)_16px] items-center gap-2 rounded-sm px-2.5 py-1.5 font-normal sm:min-h-9">
                    <Link {...backToSites}><ArrowLeft className="size-4"/><span className="leading-5">{team ? m.back_to_sites_bb182f() : m.explore_sites_title()}</span><span/></Link>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
          {!["seo", "bots"].includes(view) && (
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
          {!canViewSection(site,view) ? <EmptyState title={m.public_report_unavailable()}>{m.public_report_unavailable_help()}</EmptyState> : view === "bots" ? (<BotPage key={site.id+JSON.stringify([search.period,search.from,search.to])} site={site} selection={search}/>) : view === "seo" ? (
            <SeoPage
              site={site}
              selection={search}
              authorizationDenied={search.google === "denied"}
            />
          ) : view === "realtime" ? (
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
          ) : ["pages", "events", "sessions"].includes(view) ? (
            <DetailPage
              key={
                site.id +
                view +
                JSON.stringify([search.period, search.from, search.to, filters])
              }
              site={site}
              kind={view as "pages" | "events" | "sessions"}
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
    // Not a dashboard card: keyed outside siteReportQuery so it never blocks card refreshes.
    queryKey: ["current-visitors", site.id],
    queryFn: () => api<{ currentVisitors: number }>(`/api/sites/${site.id}/reports/current-visitors`, {}),
    refetchInterval: 10000,
  });
  if (!query.data) return null;
  return (
    <span
      title={m.value_current_visitors_9044ce({p0: query.data.currentVisitors})}
      className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
    >
      <span
        className={`size-1.5 rounded-full ${query.data.currentVisitors ? "bg-success" : "bg-muted-foreground/50"}`}
      />
      {query.data.currentVisitors}
      <span className="hidden sm:inline">{m.current_visitors_c34913()}</span>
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
  const client = useQueryClient();
  const [now, setNow] = useState(Date.now);
  const cards = siteReportQuery(site);
  const refreshing = useIsFetching({ predicate: cards }) > 0;
  // Advance the cutoff only after the previous refresh settles, so slow cards never overlap.
  const refresh = () => { if (!client.isFetching({ predicate: cards })) setNow(Date.now()); };
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden) refresh(); }, selection.period === "realtime" ? 5000 : 30000);
    return () => clearInterval(timer);
  }, [selection.period, client, site.id, site.teamId]);
  const scope: Scope = {
    site, ...reportRange(selection, now, site.timezone), includeImported, filters, refreshAt: now,
    refreshWindow: reportRefreshWindow(selection, now, site.timezone),
  };
  const query = useQuery({
    ...reportQueryOptions<OverviewCardData>(client, scope, "overview-card", [selection]),
    queryFn: async () => {
      const range = reportRange(selection, now, site.timezone);
      let data = await api<OverviewCard>(`/api/sites/${site.id}/reports/overview`, {
        includeImported,
        ...range,
        filters,
      });
      if (selection.period === "all")
        range.start = data.firstEvent ?? range.end - 86400000;
      if (data.seriesInterval) range.interval = data.seriesInterval;
      const compare = metricComparisonRange(selection, range, site.timezone);
      if (compare) compare.interval = range.interval;
      let comparisonFailed = false;
      const previous = compare
        ? await api<OverviewCard>(`/api/sites/${site.id}/reports/overview`, {
            includeImported,
            ...compare,
            filters,
          }).catch((error) => {
            if (error instanceof ApiError && [401,403].includes(error.status)) throw error;
            comparisonFailed = true;
            return undefined;
          })
        : undefined;
      if (previous?.seriesInterval && previous.seriesInterval !== range.interval) {
        range.interval = previous.seriesInterval;
        compare!.interval = previous.seriesInterval;
        data = await api<OverviewCard>(`/api/sites/${site.id}/reports/overview`, {
          includeImported, ...range, filters,
        });
      }
      return { ...data, range, previous, compare, comparisonFailed, refreshWindow: reportRefreshWindow(selection, now, site.timezone) };
    },
  });
  const data = query.data;
  return (
    <div className="grid min-w-0 grid-cols-1 gap-6">
      {query.isPending ? <Skeleton className="h-96 w-full" /> : query.error ? (
        <ErrorState error={query.error} retry={() => void query.refetch()} />
      ) : <OverviewChart data={query.data} selection={selection} site={site} metric={metric} setMetric={setMetric} />}
      <div className="grid min-w-0 grid-cols-1 items-stretch gap-6 md:grid-cols-2">
        {canViewSection(site,"sources") && <ReportPanel
          scope={scope}
          initial="source"
          onFilter={onFilter}
          tabs={[
            { id: "channel", label: m.channels_c35ffb() },
            { id: "source", label: m.sources_a488e9() },
            { id: "utm_campaign", label: m.campaigns_dc4fb5() },
            { id: "utm_source", label: m.utm_source_4ef45a() },
            { id: "utm_medium", label: m.utm_medium_2ed975() },
          ]}
        />}
        {canViewSection(site,"pages") && <ReportPanel
          scope={scope}
          onFilter={onFilter}
          tabs={[
            { id: "page", label: m.top_pages_89d9db() },
            { id: "entry_page", label: m.entry_pages_b2fc1f() },
            { id: "exit_page", label: m.exit_pages_68962c() },
          ]}
        />}
        {canViewSection(site,"geography") && <ReportPanel
          scope={scope}
          onFilter={onFilter}
          tabs={[
            { id: "map", label: m.map_41ab2e() },
            { id: "country", label: m.countries_0cc659() },
            { id: "region", label: m.regions_0b5daa() },
            { id: "city", label: m.cities_ed84a1() },
          ]}
        />}
        {canViewSection(site,"devices") && <ReportPanel
          scope={scope}
          onFilter={onFilter}
          tabs={[
            { id: "browser", label: m.browsers_e19c3b() },
            { id: "os", label: m.operating_systems_360480() },
            { id: "device", label: m.devices_e15064() },
          ]}
        />}
      </div>
      <Conversions scope={scope} hasHistory={!!(data?.history?.included.length || data?.history?.excluded.length)} onFilter={onFilter} />

      {data && !data.watermark && site.canEdit && (
        <div className="flex flex-wrap items-center justify-between gap-3 px-1 text-sm text-muted-foreground">
          <p>{m.no_events_received_yet_finish_659cab()}</p>
          <Button asChild variant="outline">
            <Link
              to="/$domain/settings/$section"
              params={{ domain: siteRouteKey(site), section: "installation" }}
              search={{}}
            >
              <Code2 />
              {m.installation_6dcf6f()} </Link>
          </Button>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-muted-foreground">
        <span>{m.timezone_7e70ca()}{site.timezone}</span>
        <Button
          variant="ghost"
          size="sm"
          className="gap-1.5 text-xs text-muted-foreground"
          disabled={refreshing}
          onClick={refresh}
        >
          <RefreshCw className="size-3" />
          {data?.watermark
            ? m.latest_event_value_d76495({p0: new Date(data.watermark).toLocaleTimeString(getLocale(), { timeZone: site.timezone, hour: "2-digit", minute: "2-digit" })})
            : m.refresh_analytics_bc87a4()}
        </Button>
      </div>
    </div>
  );
}
type OverviewCardData = OverviewCard & {
  range: ReturnType<typeof reportRange>;
  previous: OverviewCard | undefined;
  compare: ReturnType<typeof metricComparisonRange>;
  comparisonFailed: boolean;
  refreshWindow: string;
};
type OverviewMetric = "visitors" | "visits" | "pageviews" | "viewsPerVisit" | "bounceRate" | "visitDuration";
function OverviewChart({ data, selection, site, metric, setMetric }: { data: OverviewCardData; selection: DateSelection; site: Site; metric: OverviewMetric; setMetric: (metric: OverviewMetric) => void }) {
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
      selection.comparison && data.previous && data.compare
        ? seriesPoints(data.previous.series, data.compare, site.timezone, empty)
        : undefined;
  const comparisonPeriod = data.compare ? `${new Date(data.compare.start).toLocaleString(getLocale(), { timeZone: site.timezone })} – ${new Date(data.compare.end).toLocaleString(getLocale(), { timeZone: site.timezone })} (${site.timezone})` : "";
  const metrics = [
    {
      id: "visitors",
      label: m.unique_visitors_716b57(),
      value:
        data.visitors === null
          ? "—"
          : formatNumber(data.visitors),
    },
    {
      id: "visits",
      label: m.total_visits_0339c6(),
      value:
        data.visits === null
          ? "—"
          : formatNumber(data.visits),
    },
    {
      id: "pageviews",
      label: m.total_pageviews_def2fd(),
      value:
        data.pageviews === null
          ? "—"
          : formatNumber(data.pageviews),
    },
    {
      id: "viewsPerVisit",
      label: m.views_per_visit_aa3b65(),
      value:
        data.visits && data.pageviews !== null
          ? (data.pageviews / data.visits).toFixed(2)
          : "—",
    },
    {
      id: "bounceRate",
      label: m.bounce_rate_2ec91d(),
      value: data.bounceRate === null ? "—" : `${data.bounceRate.toFixed(1)}%`,
    },
    {
      id: "visitDuration",
      label: m.visit_duration_a7d86f(),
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
                        : (data.previous?.[item.id as keyof OverviewCard] as
                            | number
                            | null)
                    }
                    reverse={item.id === "bounceRate"}
                    description={data.previous ? m.metric_comparison_period({ period: comparisonPeriod, value: item.id === "viewsPerVisit" ? (data.previous.visits && data.previous.pageviews !== null ? (data.previous.pageviews / data.previous.visits).toFixed(2) : "—") : item.id === "visitDuration" ? (data.previous.visitDuration === null ? "—" : formatDuration(data.previous.visitDuration)) : item.id === "bounceRate" ? (data.previous.bounceRate === null ? "—" : `${data.previous.bounceRate.toFixed(1)}%`) : formatExactNumber(data.previous[item.id as "visitors" | "visits" | "pageviews"]) }) : m.metric_comparison_unavailable()}
                  />
                )}
                </span>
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
          comparing={!!selection.comparison && !!data.previous}
        />
        <div className="px-4 pb-2">
          {data.comparisonFailed && <p role="status" className="mt-2 text-xs text-muted-foreground">{m.metric_comparison_unavailable()}</p>}
          {(data.seriesInterval || data.previous?.seriesInterval) && (
            <p className="mt-3 px-2 text-xs text-muted-foreground">{m.includes_daily_historical_aggregates_trends_800e45()}</p>
          )}
          <HistoryNote history={data.history} label={m.overview_data_sources_81abe7()} />
          {data.previous && (
            <HistoryNote
              history={data.previous.history}
              label={m.comparison_data_sources_d7f5c9()}
            />
          )}
        </div>
        {selection.comparison && data.previous && data.compare && (
          <p className="px-5 pb-4 text-xs text-muted-foreground">
            {m.compare_bc4b2d()}{" "}
            {new Date(data.compare.start).toLocaleDateString(getLocale(), {
              timeZone: site.timezone,
            })}{" "}
            –{" "}
            {new Date(data.compare.end - 1).toLocaleDateString(getLocale(), {
              timeZone: site.timezone,
            })}{" "}
            ·{" "}
            <span className="inline-block w-5 border-t border-dashed border-muted-foreground" />{" "}
            {m.dashed_line_comparison_period_265314()} </p>
        )}
      </Card>
  );
}
function Conversions({
  hasHistory,
  scope,
  onFilter,
}: {
  scope: Scope;
  hasHistory: boolean;
  onFilter: (d: ReportDimension, value: string, missing?: boolean) => void;
}) {
  const search = useSearch({ strict: false }) as SiteSearch;
  const navigate = useNavigate();
  const [expanded, setExpanded] = useState(false);
  const panels = ['goals','properties','funnels','explore','events'].filter(key => canViewSection(scope.site,key));
  const panel = panels.includes(search.panel || '') ? search.panel! : panels[0];
  const [propertyMenu, setPropertyMenu] = useState(false);
  const properties = usePropertyKeys(scope, panel === "properties" || propertyMenu);
  const property = properties.data?.includes(search.property || "")
    ? search.property
    : properties.data?.[0];
  if (!panel) return null;
  return (
    <Card className="gap-0 py-0">
      <CardContent className="px-4 py-4 sm:px-5">
        <Tabs
          value={panel}
          onValueChange={(panel) => {
            void navigate({ ...siteReportLocation(scope.site), search: compactSiteSearch({ ...search, panel }), resetScroll: false });
          }}
        >
          <div className="mb-2 flex items-start gap-2 border-b border-border">
            <TabsList className="h-auto min-w-0 flex-1 justify-start gap-5 overflow-x-auto rounded-none bg-transparent p-0">
              {canViewSection(scope.site,"goals") && <TabsTrigger value="goals" className={reportTabClass}>
                {m.goals_57060c()} </TabsTrigger>}
              {canViewSection(scope.site,"properties") && <DropdownMenu open={propertyMenu} onOpenChange={setPropertyMenu}>
                <DropdownMenuTrigger asChild>
                  <TabsTrigger
                    value="properties"
                    className={reportTabClass}
                    aria-label={m.select_a_property_0b9c37()}
                  >
                    {m.properties_86de52()} <ChevronDown className="ml-1 size-3" />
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
                          ...siteReportLocation(scope.site),
                          search: compactSiteSearch({ ...search, panel: "properties", property: key }),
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
                      {properties.isPending ? m.loading_properties_4ba948() : m.no_properties_07b2ce()}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>}
              {canViewSection(scope.site,"funnels") && <TabsTrigger value="funnels" className={reportTabClass}>
                {m.funnels_895948()} </TabsTrigger>}
              {canViewSection(scope.site,"explore") && <TabsTrigger value="explore" className={reportTabClass}>
                {m.explore_98ceb5()} </TabsTrigger>}
              {canViewSection(scope.site,"events") && <TabsTrigger value="events" className={reportTabClass}>
                {m.custom_event_430dfe()} </TabsTrigger>}
            </TabsList>
            {scope.site.canEdit !== false && (
              <Button
                variant="ghost"
                size="icon"
                className="-mt-1 size-8 text-muted-foreground"
                aria-label={m.configure_goals_and_properties_add800()}
                onClick={() => {
                  void navigate({
                    to: "/$domain/settings/$section",
                    params: { domain: scope.site.domain, section: panel === "properties" ? "properties" : "goals" }, search: {},
                  });
                }}
              >
                <Settings2 className="size-4" />
              </Button>
            )}
            {["goals", "properties"].includes(panel) && (
              <Button
                variant="ghost"
                size="icon"
                className="-mt-1 size-8 text-muted-foreground"
                aria-label={
                  panel === "properties"
                    ? m.expand_property_report_0ad364()
                    : m.expand_goal_report_35e103()
                }
                onClick={() => setExpanded(true)}
              >
                <Maximize className="size-4" />
              </Button>
            )}
          </div>
          {canViewSection(scope.site,"events") && <TabsContent value="events">
            <EventReport scope={scope} />
          </TabsContent>}
          {canViewSection(scope.site,"funnels") && <TabsContent value="funnels">
            {hasHistory && (
              <p className="mb-3 text-xs leading-5 text-muted-foreground">
                {m.funnels_use_collected_raw_events_9f1ff1()} </p>
            )}
            <Funnels scope={scope} />
          </TabsContent>}
          {canViewSection(scope.site,"explore") && <TabsContent value="explore">
            {hasHistory && (
              <p className="mb-3 text-xs leading-5 text-muted-foreground">
                {m.path_exploration_uses_collected_raw_f49ea9()} </p>
            )}
            <Explore scope={scope} />
          </TabsContent>}
          {canViewSection(scope.site,"properties") && <TabsContent value="properties">
            <PropertyReport scope={scope} name={property} onFilter={onFilter} />
          </TabsContent>}
          {canViewSection(scope.site,"goals") && <TabsContent value="goals">
            <Goals scope={scope} onFilter={onFilter} />
          </TabsContent>}
        </Tabs>
        <Dialog open={expanded} onOpenChange={setExpanded}>
          <DialogContent className="flex max-h-[90dvh] flex-col overflow-auto sm:max-w-4xl">
            <DialogHeader>
              <DialogTitle>
                {panel === "properties" ? property : m.conversion_goals_9caa16()}
              </DialogTitle>
              <DialogDescription>
                {scope.site.domain} {m.current_dates_and_filters_1d07ab()} </DialogDescription>
            </DialogHeader>
            {panel === "properties" && property ? (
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
function EventReport({ scope }: { scope: Scope }) {
  const client = useQueryClient();
  const query = useQuery({
    ...reportQueryOptions<DimensionReport>(client, scope, "event-report"),
    queryFn: () => api<DimensionReport>(`/api/sites/${scope.site.id}/reports/events`, { ...reportBody(scope), limit: 20 }),
  });
  if (query.error) return <ErrorState error={query.error} retry={() => void query.refetch()} />;
  if (query.isPending) return <Skeleton className="h-48" />;
  return <>
            <DataTable
              ranking
              enableSorting={false}
              data={query.data.rows}
              label={m.custom_event_430dfe()}
              columns={[
                { accessorKey: "name", header: m.event_name_cb48b5() },
                {
                  accessorKey: "visitors",
                  header: m.visitors_8b358d(),
                  cell: ({ getValue }) => formatNumber(getValue()),
                },
                {
                  accessorKey: "events",
                  header: m.completions_0a9354(),
                  cell: ({ getValue }) => formatNumber(getValue()),
                },
              ]}
            />
            <HistoryNote history={query.data.history} label={m.custom_event_data_sources_206ab4()} />
  </>;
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
  const client = useQueryClient();
  const query = useQuery({
    ...reportQueryOptions<GoalReport[]>(client, scope, "goals"),
    queryFn: () =>
      api<GoalReport[]>(`/api/sites/${scope.site.id}/reports/goals`, reportBody(scope)),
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
        label={m.conversion_goals_9caa16()}
        empty={m.no_goals_yet_add_one_152a83()}
        columns={[
          {
            accessorKey: "name",
            header: m.goals_57060c(),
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
            header: m.unique_conversions_561b2a(),
            size: 88,
            cell: ({ getValue }) => formatNumber(getValue()),
          },
          {
            accessorKey: "events",
            header: m.total_completions_daff30(),
            size: 88,
            cell: ({ getValue }) => formatNumber(getValue()),
          },
          {
            accessorKey: "rate",
            header: m.conversion_rate_2acef1(),
            size: 88,
            cell: ({ getValue }) =>
              getValue() === null ? "—" : Number(getValue()).toFixed(1) + "%",
          },
        ]}
      />
      {query.data.some((g) => g.scrollThreshold !== undefined) && (
        <p className="mt-3 text-xs text-muted-foreground">
          {m.scroll_goals_are_deduplicated_by_e10170()} </p>
      )}
      <HistoryNote
        history={mergeHistory(query.data.map((g) => g.history))}
        label={m.goal_data_sources_e0c85d()}
      />
    </>
  );
}
