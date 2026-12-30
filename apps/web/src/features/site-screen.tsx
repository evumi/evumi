import { OverviewChart, type OverviewMetric } from "./reports/overview-chart";
import { teamSitesLocation, exploreSitesLocation, directoryPreference, rememberDirectory } from "../lib/team-sites";
import { canViewSection, canFilterDimension, siteRouteKey } from "@evumi/shared";
import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import { onReportResume, reportBody, reportQueryOptions, reportRefreshWindow, siteReportQuery } from "../lib/report-query";
import { HistoryNote, mergeHistory } from "../features/reports/history-note";
import { Link, useNavigate, useParams, useRouter, useSearch } from "@tanstack/react-router";
import { compactSiteSearch, selectedReportProperty, type SiteSearch } from "../lib/site-search";
import { importLocation, siteReportLocation, type SiteView } from "../lib/site-routes";
import { preloadableLazy } from "../lib/preloadable-lazy";
import { QueryClient, QueryClientProvider, useQuery, useQueryClient, useIsFetching } from "@tanstack/react-query";
import { Suspense, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";

const LazySiteSettings = preloadableLazy(() => import("../features/settings/site-settings").then((mod) => mod.SiteSettings));
const LazyRealtimePage = preloadableLazy(() => import("../features/details/realtime-page").then((mod) => mod.RealtimePage));
const LazyDetailPage = preloadableLazy(() => import("../features/details/detail-page").then((mod) => mod.DetailPage));
const LazySeoPage = preloadableLazy(() => import("../features/details/seo-page").then((mod) => mod.SeoPage));
const LazyBotPage = preloadableLazy(() => import("../features/details/bot-page").then((mod) => mod.BotPage));
const LazyFunnels = preloadableLazy(() => import("../features/reports/funnels").then((mod) => mod.Funnels));
const LazyExplore = preloadableLazy(() => import("../features/reports/explore").then((mod) => mod.Explore));
const LazyRetentionView = preloadableLazy(() => import("../features/reports/retention-view").then((mod) => mod.RetentionView));
const LazyRetentionPage = preloadableLazy(() => import("../features/reports/retention-view").then((mod) => mod.RetentionPage));
const LazyWebVitalsPage = preloadableLazy(() => import("../features/reports/web-vitals").then((mod) => mod.WebVitalsPage));
const LazyErrorsPage = preloadableLazy(() => import("../features/reports/errors").then((mod) => mod.ErrorsPage));

const viewPreloaders: Record<string, () => Promise<unknown>> = {
  settings: LazySiteSettings.preload,
  realtime: LazyRealtimePage.preload,
  pages: LazyDetailPage.preload,
  events: LazyDetailPage.preload,
  sessions: LazyDetailPage.preload,
  seo: LazySeoPage.preload,
  bots: LazyBotPage.preload,
  retention: LazyRetentionPage.preload,
  vitals: LazyWebVitalsPage.preload,
  errors: LazyErrorsPage.preload,
};
const idleReportViews = ["pages", "vitals", "errors"] as const;
const menuReportViews = ["pages", "vitals", "errors", "retention", "seo", "bots"] as const;
function preloadSiteView(view: string) {
  const loader = viewPreloaders[view];
  if (loader) void loader().catch(() => {});
}
function preloadVisibleReportViews(site: Site, views: readonly string[]) {
  for (const key of views) {
    if (canViewSection(site, key)) preloadSiteView(key);
  }
}
const detailTitles = {
  get pages() { return m.pages_452c7b(); },
  get events() { return m.events_c56020(); },
  get sessions() { return m.sessions_a63280(); },
  get realtime() { return m.realtime_c69ec2(); },
  get retention() { return m.retention_title(); },
  get vitals() { return m.vitals_title(); },
  get errors() { return m.errors_title(); },
  seo: "SEO",
};
import { Bug, Gauge } from "lucide-react";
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
import { ApiError, api, isTwoFactorRequired } from "../lib/api";
import { TeamTwoFactorNotice } from "./account/team-two-factor";
import { authClient } from "@evumi/auth/client";
import {
  validDashboardFilters,
  isSegmentFilter,
  maxReportFilters,
  type DashboardFilter,
  type ReportFilter,
  type ReportDimension,
  type GoalReport,
} from "@evumi/shared";
import {
  ReportPanel,
  ExpandedReport,
  dimensionLabel,
  type Scope,
  reportTabClass,
} from "../features/reports/report-panel";
import { GoalReportRows } from "../features/reports/report-rows";
import {
  PropertyReport,
  usePropertyKeys,
} from "../features/reports/property-report";
import { FilterButton, FilterChips } from "../features/reports/filters";
import { SaveSegmentButton, SegmentChip, SegmentDialogs, SegmentMenu, applySegment, expandedFilterCount, fitFilterLimit, segmentsAvailable, useSegments, type SegmentDialogState } from "../features/reports/segments";
import {
  safeDateSelection,
  safeReportRange,
  seriesPoints,
  type DateSelection,
} from "../lib/report-range";
import { eagerComparisonRange, overviewCardData, overviewComparisonQueryOptions, overviewComparisonRawQueryOptions, overviewCurrentQueryOptions, type OverviewCardData } from "../lib/overview-query";
import { MetricChange } from "./reports/metric-change";
import { DatePicker } from "../features/reports/date-picker";
import { AppFrame, AuthError, useSignedInWorkspace } from "../components/app-frame";
import { annotationListStart } from "../lib/annotations";
import { AskControl } from "./ask/ask-panel";
import { useAnnotations } from "./reports/annotations";

export function SiteScreen({ view = "overview", section = "general", source = "csv" }: { view?: SiteView; section?: string; source?: "csv" | "umami" | "ce" | "ga4" }) {
  const { domain, publicSiteId } = useParams({ strict: false }) as { domain?: string; publicSiteId?: string };
  const accessKey = publicSiteId ? `share/${publicSiteId}` : domain!;
  const session = authClient.useSession();
  const queryClient = useQueryClient();
  const userId = session.data?.user.id;
  // Seed signed-in site switches from cached workspace data so report cards start at t=0ms
  // while site-access revalidates visibility/2FA in the background.
  const workspacePlaceholder = useMemo<Site | undefined>(() => {
    if (publicSiteId || !userId || !domain) return undefined;
    const cached = queryClient.getQueryData<Omit<Me, "user">>(["workspace", userId]);
    const key = domain.toLowerCase();
    const match = cached?.sites.find((s) => s.domain.toLowerCase() === key);
    if (!match) return undefined;
    if (cached?.teams.find((t) => t.id === match.teamId)?.locked) return undefined;
    return { ...match, publicAccess: false, routeKey: match.domain };
  }, [publicSiteId, userId, domain, queryClient]);
  const access = useQuery({
    queryKey: ["site-access", accessKey, userId || "anonymous"],
    queryFn: () => api<Site>(publicSiteId ? `/api/share-access/${encodeURIComponent(publicSiteId)}` : `/api/site-access/${encodeURIComponent(domain!)}`),
    enabled: !session.isPending && !session.error,
    placeholderData: workspacePlaceholder,
    staleTime: userId ? 60_000 : 15_000,
    retry: false,
    refetchInterval: userId ? 60_000 : 15_000,
  });
  const error = session.error || access.error;
  if (isTwoFactorRequired(access.error) && session.data?.user) {
    return <SignedInTwoFactorScreen key={session.data.user.id} user={session.data.user} />;
  }
  if (error) return <AppFrame>
    {isTwoFactorRequired(access.error)
      // The site's team requires two-factor authentication and this account has not enabled it.
      ? <TeamTwoFactorNotice />
      : access.error instanceof ApiError && [401, 403, 404].includes(access.error.status)
      ? <EmptyState title={m.site_not_found_or_access_67525f()} action={<Button asChild><Link to="/sites">{m.back_to_sites_bb182f()}</Link></Button>}>{m.private_sites_are_available_only_d917bf()}</EmptyState>
      : <ErrorState error={new Error(error.message || m.could_not_load_the_site_e2e104())} retry={() => { void session.refetch(); void access.refetch(); }} />}
  </AppFrame>;
  if (session.data?.user) {
    return (
      <SignedInSiteScreen
        key={session.data.user.id}
        user={session.data.user}
        site={access.data}
        isPlaceholderSite={access.isPlaceholderData}
        view={view}
        section={section}
        source={source}
      />
    );
  }
  if (!access.data) return <AppFrame><Skeleton className="h-96" /></AppFrame>;
  const page = <SitePage me={null} site={access.data} view={view} section={section} source={source} />;
  return access.data.publicAccess
    ? <PublicReportCache key={JSON.stringify([access.data.id, undefined, access.data.publicSettings])}>{page}</PublicReportCache>
    : page;
}

function SignedInTwoFactorScreen({ user }: { user: Me["user"] }) {
  const workspace = useSignedInWorkspace(user);
  return (
    <AppFrame
      me={workspace.me}
      loadingUser={workspace.me ? null : user}
      onWorkspaceRetry={workspace.error ? workspace.retry : undefined}
    >
      <TeamTwoFactorNotice />
    </AppFrame>
  );
}

function isUnauthorizedError(error: unknown): boolean {
  if (error instanceof ApiError) return error.status === 401;
  if (error && typeof error === "object") {
    const candidate = error as { status?: unknown; statusCode?: unknown; code?: unknown };
    if (candidate.status === 401 || candidate.statusCode === 401) return true;
    if (candidate.code === "UNAUTHORIZED") return true;
  }
  return false;
}

// Start loading workspace and organizations in parallel with site-access, and never
// block SitePage report cards behind the header's workspace/organization queries.
function SignedInSiteScreen({
  user,
  site,
  isPlaceholderSite = false,
  view,
  section,
  source,
}: {
  user: Me["user"];
  site?: Site;
  isPlaceholderSite?: boolean;
  view: SiteView;
  section: string;
  source: "csv" | "umami" | "ce" | "ga4";
}) {
  const workspace = useSignedInWorkspace(user);
  const unauthorized = isUnauthorizedError(workspace.error);
  if (unauthorized && !site?.publicAccess) {
    return <AuthError error={workspace.error!} retry={workspace.retry} />;
  }
  if (!site) {
    return (
      <AppFrame
        me={workspace.me}
        loadingUser={workspace.me || unauthorized ? null : user}
        onWorkspaceRetry={workspace.error && !unauthorized ? workspace.retry : undefined}
      >
        <Skeleton className="h-96" />
      </AppFrame>
    );
  }
  if (unauthorized && site.publicAccess) {
    const page = (
      <SitePage
        me={null}
        loadingUser={null}
        site={site}
        view={view}
        section={section}
        source={source}
      />
    );
    return (
      <PublicReportCache key={JSON.stringify([site.id, undefined, site.publicSettings])}>
        {page}
      </PublicReportCache>
    );
  }
  const page = (
    <SitePage
      me={workspace.me}
      loadingUser={workspace.me ? null : user}
      onWorkspaceRetry={workspace.error ? workspace.retry : undefined}
      site={site}
      isPlaceholderSite={isPlaceholderSite}
      view={view}
      section={section}
      source={source}
    />
  );
  return site.publicAccess
    ? <PublicReportCache key={JSON.stringify([site.id, user.id, site.publicSettings])}>{page}</PublicReportCache>
    : page;
}
// Anonymous/unauthorized views never reuse a member's report cache, even when
// a session expires, membership is revoked, or sharing settings change.
function PublicReportCache({ children }: { children: ReactNode }) {
  const parent = useQueryClient();
  const [client] = useState(() => new QueryClient({defaultOptions:parent.getDefaultOptions()}));
  useEffect(() => () => client.clear(), [client]);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function SitePage({ me, loadingUser, onWorkspaceRetry, site, isPlaceholderSite = false, view, section, source }: { me: Me | null; loadingUser?: Me["user"] | null; onWorkspaceRetry?: () => void; site: Site; isPlaceholderSite?: boolean; view: SiteView; section: string; source: "csv" | "umami" | "ce" | "ga4" }) {
  const search = useSearch({ strict: false }) as SiteSearch;
  const navigate = useNavigate();
  const router = useRouter();
  const client = useQueryClient();
  const [segmentDialog, setSegmentDialog] = useState<SegmentDialogState | null>(null);
  // Applied segments count as their stored filters toward the 12-filter limit.
  const segments = useSegments(site, !!search.filters?.includes('"segment"')).data;
  const { domain, publicSiteId } = useParams({strict:false}) as {domain?:string;publicSiteId?:string};
  const currentRoute = publicSiteId ? `share/${publicSiteId}` : domain;
  const needsPublicRedirect = site.publicAccess && currentRoute !== siteRouteKey(site);
  const team = me?.teams.find(t => t.id === site.teamId);
  const backToSites = team ? teamSitesLocation(team) : exploreSitesLocation();
  const cards = useMemo(() => siteReportQuery(site), [site.id, site.teamId]);
  // Share one site-level cutoff clock across report views so warm switches within staleTime
  // hit the TanStack Query cache instead of re-blasting DuckDB with fresh millisecond timestamps.
  const clockScope = JSON.stringify([site.id, search.period ?? null, search.from ?? null, search.to ?? null]);
  const staleMs = search.period === "realtime" ? 5_000 : 15_000;
  const [clock, setClock] = useState(() => ({ scope: clockScope, view, now: Date.now() }));
  let reportNow = clock.now;
  if (clock.scope !== clockScope || (clock.view !== view && Date.now() - clock.now >= staleMs)) {
    reportNow = Date.now();
    setClock({ scope: clockScope, view, now: reportNow });
  } else if (clock.view !== view) {
    setClock({ scope: clockScope, view, now: clock.now });
  }
  const refreshReportClock = () => {
    if (!client.isFetching({ predicate: cards })) {
      setClock((prev) => ({ ...prev, now: Date.now() }));
    }
  };
  useEffect(() => {
    if (needsPublicRedirect || view === "settings") return;
    const stopResume = onReportResume(refreshReportClock);
    if (view !== "overview") return stopResume;
    const timer = setInterval(() => {
      if (!document.hidden) refreshReportClock();
    }, search.period === "realtime" ? 5000 : 30000);
    return () => {
      clearInterval(timer);
      stopResume();
    };
  }, [needsPublicRedirect, view, search.period, client, site.id, site.teamId]);
  useEffect(() => {
    if (me && team) rememberDirectory(me.user.id, team.id, !!directoryPreference(me.user.id).explore);
  }, [me?.user.id, team?.id]);
  useEffect(() => {
    if (!needsPublicRedirect) return;
    void navigate({...siteReportLocation(site, view),search:compactSiteSearch(search,view),replace:true});
  }, [needsPublicRedirect, site.routeKey, currentRoute, view, navigate]);
  // Warm lightweight primary report chunks (DetailPage, Web Vitals, Errors; ~3-4 KB gzip each)
  // and the /$view route module during idle time so cold report switching starts fetching at t=0ms.
  const warmRouteKey = siteRouteKey(site);
  const warmView = (["pages", "events", "sessions", "vitals", "errors"] as const).find((v) => canViewSection(site, v));
  useEffect(() => {
    if (needsPublicRedirect || isPlaceholderSite || view !== "overview" || !warmView) return;
    const target = warmRouteKey.startsWith("share/")
      ? { to: "/share/$publicSiteId/$view" as const, params: { publicSiteId: warmRouteKey.slice(6), view: warmView } }
      : { to: "/$domain/$view" as const, params: { domain: warmRouteKey, view: warmView } };
    const warm = () => {
      preloadVisibleReportViews(site, idleReportViews);
      void router.preloadRoute({ ...target, search: {} }).catch(() => {});
    };
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (w.requestIdleCallback) {
      const id = w.requestIdleCallback(warm, { timeout: 1500 });
      return () => w.cancelIdleCallback?.(id);
    }
    const timer = window.setTimeout(warm, 300);
    return () => window.clearTimeout(timer);
  }, [needsPublicRedirect, isPlaceholderSite, view, warmRouteKey, warmView, router, site]);
  // The canonical page owns the report requests; mounting them before this
  // redirect would issue another full batch when the public cache remounts.
  if (needsPublicRedirect) return <AppFrame me={me} loadingUser={loadingUser} onWorkspaceRetry={onWorkspaceRetry}><Skeleton className="h-96" /></AppFrame>;
  const updateSearch = (next: Partial<SiteSearch>) => navigate({
    ...siteReportLocation(site, view),
    search: compactSiteSearch(next, view), resetScroll: false,
  });
  let filters: DashboardFilter[] = [];
  try {
    filters = validDashboardFilters(search.filters ? JSON.parse(search.filters) : []);
  } catch {}
  // Saved segments stay out of public share pages, like other non-public filters.
  filters = filters.filter(f => isSegmentFilter(f) ? segmentsAvailable(site) : canFilterDimension(site, f.dimension));
  const setFilters = (next: DashboardFilter[]) => {
    void updateSearch({ ...search, filters: next.length ? JSON.stringify(next) : undefined });
  };
  const filterCount = expandedFilterCount(filters, segments);
  const limitMessage = filterCount >= maxReportFilters
    ? filters.some(isSegmentFilter) ? m.segments_filter_limit_reached_with_segment() : m.segments_filter_limit_reached()
    : undefined;
  /** Adds or replaces the filter on `dimension`, dropping trailing filters that would pass the limit. */
  const addFilter = (filter: ReportFilter) =>
    setFilters([...fitFilterLimit(filters.filter((f) => f.dimension !== filter.dimension), segments), filter]);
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
      loadingUser={loadingUser}
      onWorkspaceRetry={onWorkspaceRetry}
      teamId={site.teamId}
      onTeamChange={(team) => {
        void navigate(teamSitesLocation(me?.teams.find(t => t.id === team)));
      }}
    >
      {view === "settings" && isPlaceholderSite ? (
        <Skeleton className="h-96 w-full" />
      ) : view === "settings" && !site.canEdit ? (
        <EmptyState title={m.no_permission_to_manage_this_a483a7()}>{m.public_sharing_provides_read_only_81e89b()}</EmptyState>
      ) : view === "settings" ? (
        <Suspense fallback={<Skeleton className="h-96 w-full" />}>
          <LazySiteSettings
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
        </Suspense>
      ) : (
        <>
          <div className="mb-4 flex min-w-0 flex-wrap items-center justify-between gap-x-1 gap-y-1 sm:mb-5 sm:flex-nowrap sm:gap-2">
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
                  filterCount={filterCount}
                  limitMessage={limitMessage}
                  onChange={setFilters}
                  menuExtra={segmentsAvailable(site) ? () => (
                    <SegmentMenu site={site} filters={filters} onApply={(segment) => setFilters(applySegment(filters, segment))} onDialog={setSegmentDialog} />
                  ) : undefined}
                  site={site}
                  selection={{
                    period: search.period,
                    from: search.from,
                    to: search.to,
                    comparison: search.comparison,
                    compareFrom: search.compareFrom,
                    compareTo: search.compareTo,
                    matchDayOfWeek: search.matchDayOfWeek,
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
                  allowComparison={view === "overview" || view === "vitals"}
                  calendarOnly={view === "seo"}
                  onChange={(value) => {
                    void updateSearch({ ...search, ...value });
                  }}
                />
              )}
              {!site.publicAccess && !isPlaceholderSite && <AskControl site={site} selection={search} filters={filters} />}
              <DropdownMenu onOpenChange={(open) => { if (open) preloadVisibleReportViews(site, menuReportViews); }}>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="36"
                    className="max-w-24 gap-1 px-1.5 min-[380px]:max-w-40 sm:max-w-none sm:gap-2 sm:px-2.5"
                    onMouseEnter={() => preloadVisibleReportViews(site, menuReportViews)}
                    onFocus={() => preloadVisibleReportViews(site, menuReportViews)}
                    aria-label={m.switch_report_currently_value_b668c5({p0: view === 'overview' ? m.overview_b1ce57() : view === 'bots' ? m.bot_traffic_a5e738() : detailTitles[view as keyof typeof detailTitles] || m.overview_b1ce57()})}
                  >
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
                    {key:'retention', title:m.retention_title(), icon:CalendarDays},
                    {key:'vitals', title:m.vitals_title(), icon:Gauge},
                    {key:'errors', title:m.errors_title(), icon:Bug},
                    {key:'seo', title:'SEO', icon:Search},
                    {key:'bots', title:m.bot_traffic_a5e738(), icon:Bot},
                  ].filter(({key}) => canViewSection(site,key)).map(({key,title,icon:Icon}) => (
                    <DropdownMenuItem key={key} asChild className="grid min-h-11 grid-cols-[16px_minmax(0,1fr)_16px] items-center gap-2 rounded-sm px-2.5 py-1.5 font-normal sm:min-h-9 data-[current=true]:bg-muted data-[current=true]:font-medium" data-current={view===key}>
                      <Link
                        {...siteReportLocation(site, key)}
                        search={compactSiteSearch(search,key as SiteView)}
                        aria-current={view===key?'page':undefined}
                        onMouseEnter={() => preloadSiteView(key)}
                        onFocus={() => preloadSiteView(key)}
                      >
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
                    <Link to="/$domain/settings/$section" params={{domain:siteRouteKey(site),section:'visibility'}} search={{}} onMouseEnter={() => preloadSiteView("settings")} onFocus={() => preloadSiteView("settings")}><Eye className="size-4"/><span>{m.public_settings_title()}</span><span/></Link>
                  </DropdownMenuItem>}
                  {site.canEdit && <DropdownMenuItem asChild className="grid min-h-11 grid-cols-[16px_minmax(0,1fr)_16px] items-center gap-2 rounded-sm px-2.5 py-1.5 font-normal sm:min-h-9">
                    <Link to="/$domain/settings/$section" params={{domain:siteRouteKey(site),section:'general'}} search={{}} onMouseEnter={() => preloadSiteView("settings")} onFocus={() => preloadSiteView("settings")}><Settings2 className="size-4"/><span className="leading-5">{m.site_settings_f0cac3()}</span><span/></Link>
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
              segmentChip={(filter, remove) => (
                <SegmentChip site={site} filter={filter} onRemove={remove} onOpen={(segmentId) => setSegmentDialog({ kind: "edit", segmentId })} />
              )}
              actions={<>
                {segmentsAvailable(site) && <SaveSegmentButton filters={filters} onDialog={setSegmentDialog} />}
                {limitMessage && <span role="status" className="text-xs text-muted-foreground">{limitMessage}</span>}
              </>}
              site={site}
              selection={{
                period: search.period,
                from: search.from,
                to: search.to,
                comparison: search.comparison,
                compareFrom: search.compareFrom,
                compareTo: search.compareTo,
                matchDayOfWeek: search.matchDayOfWeek,
              }}
            />
          )}
          <SegmentDialogs site={site} filters={filters} state={segmentDialog} onState={setSegmentDialog} onChange={setFilters} />
          {!canViewSection(site,view) ? <EmptyState title={m.public_report_unavailable()}>{m.public_report_unavailable_help()}</EmptyState> : view === "bots" ? (
            <Suspense fallback={<Skeleton className="h-96 w-full" />}>
              <LazyBotPage key={site.id} site={site} selection={search} now={reportNow}/>
            </Suspense>
          ) : view === "seo" ? (
            <Suspense fallback={<Skeleton className="h-96 w-full" />}>
              <LazySeoPage
                site={site}
                selection={search}
                authorizationDenied={search.google === "denied"}
              />
            </Suspense>
          ) : view === "retention" ? (
            <Suspense fallback={<Skeleton className="h-96 w-full" />}>
              <LazyRetentionPage
                key={site.id}
                site={site}
                selection={search}
                filters={filters}
                includeImported={search.includeImported !== false}
                now={reportNow}
              />
            </Suspense>
          ) : view === "vitals" ? (
            <Suspense fallback={<Skeleton className="h-96 w-full" />}>
              <LazyWebVitalsPage
                key={site.id}
                site={site}
                selection={search}
                filters={filters}
                now={reportNow}
                onFilter={(dimension, value) => addFilter({ dimension, operator: "is", values: [value] })}
              />
            </Suspense>
          ) : view === "errors" ? (
            <Suspense fallback={<Skeleton className="h-96 w-full" />}>
              <LazyErrorsPage
                key={site.id}
                site={site}
                selection={search}
                filters={filters}
                now={reportNow}
                issue={search.issue}
                onOpenIssue={(fingerprint) =>
                  void navigate({
                    ...siteReportLocation(site, "errors"),
                    search: compactSiteSearch({ ...search, issue: fingerprint ?? undefined }, "errors"),
                    resetScroll: true,
                  })
                }
                onFilter={(dimension, value) => addFilter({ dimension, operator: "is", values: [value] })}
              />
            </Suspense>
          ) : view === "realtime" ? (
            <Suspense fallback={<Skeleton className="h-[34rem] w-full" />}>
              <LazyRealtimePage
                site={site}
                filters={filters}
                onFilter={(dimension, value) =>
                  addFilter({ dimension, operator: "is", values: [value] })
                }
              />
            </Suspense>
          ) : ["pages", "events", "sessions"].includes(view) ? (
            <Suspense fallback={<Skeleton className="h-96 w-full" />}>
              <LazyDetailPage
                key={`${site.id}:${view}`}
                site={site}
                kind={view as "pages" | "events" | "sessions"}
                selection={search}
                filters={filters}
                now={reportNow}
              />
            </Suspense>
          ) : (
            <Analytics
              key={site.id}
              site={site}
              isPlaceholderSite={isPlaceholderSite}
              includeImported={search.includeImported !== false}
              now={reportNow}
              onRefresh={refreshReportClock}
              selection={{
                period: search.period,
                from: search.from,
                to: search.to,
                comparison: search.comparison,
                compareFrom: search.compareFrom,
                compareTo: search.compareTo,
                matchDayOfWeek: search.matchDayOfWeek,
              }}
              filters={filters}
              onFilter={(dimension, value, missing) =>
                addFilter({
                  dimension,
                  operator: missing ? "is_not_set" : "is",
                  values: missing ? [] : [value],
                })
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
    queryFn: ({ signal }: { signal: AbortSignal }) => api<{ currentVisitors: number }>(`/api/sites/${site.id}/reports/current-visitors`, {}, undefined, signal),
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

function AnalyticsRefreshButton({
  site,
  watermark,
  onRefresh,
}: {
  site: Site;
  watermark?: number | null;
  onRefresh: () => void;
}) {
  const refreshing = useIsFetching({ predicate: siteReportQuery(site) }) > 0;
  return (
    <Button
      variant="ghost"
      size="sm"
      className="gap-1.5 text-xs text-muted-foreground"
      disabled={refreshing}
      onClick={onRefresh}
    >
      <RefreshCw className="size-3" />
      {watermark
        ? m.latest_event_value_d76495({p0: new Date(watermark).toLocaleTimeString(getLocale(), { timeZone: site.timezone, hour: "2-digit", minute: "2-digit" })})
        : m.refresh_analytics_bc87a4()}
    </Button>
  );
}

/**
 * First child of `Analytics` so React's depth-first `useEffect` order dispatches
 * `/reports/overview` (#1) and `/reports/metrics` (#2) BEFORE below-the-fold
 * breakdown cards, avoiding queue inversion and warming `totalsCache` first.
 */
function OverviewHeroSection({
  scope,
  selection,
  metric,
  setMetric,
  annotationStart,
  isPlaceholderSite,
}: {
  scope: Scope;
  selection: DateSelection;
  metric: OverviewMetric;
  setMetric: (metric: OverviewMetric) => void;
  annotationStart: number;
  isPlaceholderSite: boolean;
}) {
  const client = useQueryClient();
  const { site } = scope;
  const eagerCompare = useMemo(
    () => eagerComparisonRange(scope, selection),
    [scope, selection],
  );
  // Dispatch primary overview first, comparison metrics second, annotations third.
  const query = useQuery(overviewCurrentQueryOptions(client, scope, selection));
  useQuery(overviewComparisonRawQueryOptions(scope, selection, eagerCompare, !!eagerCompare));
  useAnnotations(site, annotationStart, !site.publicAccess && !isPlaceholderSite);
  const comparison = useQuery(
    overviewComparisonQueryOptions(scope, selection, query.data, !query.isPlaceholderData, undefined, client),
  );
  const data = useMemo(
    () => query.data && overviewCardData(query.data, comparison.data, selection, site.timezone),
    [query.data, comparison.data, selection, site.timezone],
  );
  const error = query.error || comparison.error;
  if (error) {
    return (
      <ErrorState
        error={error}
        retry={() => void (query.error ? query.refetch() : comparison.refetch())}
      />
    );
  }
  if (!data) return <Skeleton className="h-96 w-full" />;
  return (
    <OverviewChart
      data={data}
      selection={selection}
      site={site}
      metric={metric}
      setMetric={setMetric}
      annotations={!site.publicAccess}
      annotationsStart={annotationStart}
    />
  );
}

function Analytics({
  includeImported,
  site,
  isPlaceholderSite = false,
  now,
  onRefresh,
  selection,
  filters,
  onFilter,
}: {
  site: Site;
  isPlaceholderSite?: boolean;
  now: number;
  onRefresh: () => void;
  selection: DateSelection;
  includeImported: boolean;
  filters: DashboardFilter[];
  onFilter: (
    dimension: ReportDimension,
    value: string,
    missing?: boolean,
  ) => void;
}) {
  const [metric, setMetric] = useState<OverviewMetric>("visitors");
  const client = useQueryClient();
  const refresh = onRefresh;
  const effectiveSelection = useMemo(
    () => safeDateSelection(selection, now, site.timezone),
    [selection.period, selection.from, selection.to, selection.comparison, selection.compareFrom, selection.compareTo, selection.matchDayOfWeek, now, site.timezone],
  );
  const scope = useMemo<Scope>(() => ({
    site,
    ...safeReportRange(effectiveSelection, now, site.timezone),
    includeImported,
    filters,
    refreshAt: now,
    refreshWindow: reportRefreshWindow(effectiveSelection, now, site.timezone),
  }), [site, effectiveSelection, now, includeImported, filters]);
  const annotationStart = useMemo(
    () => (effectiveSelection.period === "all" ? 0 : annotationListStart(scope.start, site.timezone)),
    [effectiveSelection.period, scope.start, site.timezone],
  );
  // Shares the exact same queryKey already dispatched first by OverviewHeroSection (zero duplicate fetch).
  const overviewQuery = useQuery(overviewCurrentQueryOptions(client, scope, effectiveSelection));
  const data = overviewQuery.data;
  const locale = getLocale();
  const hideHostname = Boolean(site.publicAccess && site.publicSettings?.hideName);
  const sourceTabs = useMemo<{ id: ReportDimension | "map"; label: string }[]>(() => [
    { id: "channel", label: m.channels_c35ffb() },
    { id: "source", label: m.sources_a488e9() },
    { id: "referrer", label: dimensionLabel("referrer") },
    { id: "utm_campaign", label: m.campaigns_dc4fb5() },
    { id: "utm_source", label: m.utm_source_4ef45a() },
    { id: "utm_medium", label: m.utm_medium_2ed975() },
    { id: "utm_content", label: m.utm_content_fb9d3d() },
    { id: "utm_term", label: m.utm_term_3ad242() },
  ], [locale]);
  const pageTabs = useMemo<{ id: ReportDimension | "map"; label: string }[]>(() => [
    { id: "page", label: m.top_pages_89d9db() },
    { id: "entry_page", label: m.entry_pages_b2fc1f() },
    { id: "exit_page", label: m.exit_pages_68962c() },
    ...(!hideHostname ? [{ id: "hostname" as const, label: m.hostnames_0224c3() }] : []),
  ], [locale, hideHostname]);
  const geoTabs = useMemo<{ id: ReportDimension | "map"; label: string }[]>(() => [
    { id: "map", label: m.map_41ab2e() },
    { id: "country", label: m.countries_0cc659() },
    { id: "region", label: m.regions_0b5daa() },
    { id: "city", label: m.cities_ed84a1() },
  ], [locale]);
  const deviceTabs = useMemo<{ id: ReportDimension | "map"; label: string }[]>(() => [
    { id: "browser", label: m.browsers_e19c3b() },
    { id: "browser_version", label: dimensionLabel("browser_version") },
    { id: "os", label: m.operating_systems_360480() },
    { id: "os_version", label: dimensionLabel("os_version") },
    { id: "device", label: m.devices_e15064() },
  ], [locale]);
  return (
    <div className="grid min-w-0 grid-cols-1 gap-6">
      <OverviewHeroSection
        scope={scope}
        selection={effectiveSelection}
        metric={metric}
        setMetric={setMetric}
        annotationStart={annotationStart}
        isPlaceholderSite={isPlaceholderSite}
      />
      <div className="grid min-w-0 grid-cols-1 items-stretch gap-6 md:grid-cols-2">
        {canViewSection(site,"sources") && <ReportPanel
          scope={scope}
          initial="source"
          onFilter={onFilter}
          tabs={sourceTabs}
        />}
        {canViewSection(site,"pages") && <ReportPanel
          scope={scope}
          onFilter={onFilter}
          tabs={pageTabs}
        />}
        {canViewSection(site,"geography") && <ReportPanel
          scope={scope}
          onFilter={onFilter}
          tabs={geoTabs}
        />}
        {canViewSection(site,"devices") && <ReportPanel
          scope={scope}
          onFilter={onFilter}
          tabs={deviceTabs}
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
        <span>{m.site_timezone_label({ timezone: site.timezone })}</span>
        <AnalyticsRefreshButton site={site} watermark={data?.watermark} onRefresh={refresh} />
      </div>
    </div>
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
  const panels = ['goals','properties','funnels','explore','retention','events'].filter(key => canViewSection(scope.site,key));
  const panel = panels.includes(search.panel || '') ? search.panel! : panels[0];
  const [propertyMenu, setPropertyMenu] = useState(false);
  const properties = usePropertyKeys(scope, panel === "properties" || propertyMenu);
  const property = selectedReportProperty(scope.site, search.property, properties.data);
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
              {canViewSection(scope.site,"funnels") && <TabsTrigger value="funnels" className={reportTabClass} onMouseEnter={() => void LazyFunnels.preload().catch(() => {})} onFocus={() => void LazyFunnels.preload().catch(() => {})}>
                {m.funnels_895948()} </TabsTrigger>}
              {canViewSection(scope.site,"explore") && <TabsTrigger value="explore" className={reportTabClass} onMouseEnter={() => void LazyExplore.preload().catch(() => {})} onFocus={() => void LazyExplore.preload().catch(() => {})}>
                {m.explore_98ceb5()} </TabsTrigger>}
              {canViewSection(scope.site,"retention") && <TabsTrigger value="retention" className={reportTabClass} onMouseEnter={() => void LazyRetentionView.preload().catch(() => {})} onFocus={() => void LazyRetentionView.preload().catch(() => {})}>
                {m.retention_title()} </TabsTrigger>}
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
            <Suspense fallback={<Skeleton className="h-48 w-full" />}>
              <LazyFunnels scope={scope} />
            </Suspense>
          </TabsContent>}
          {canViewSection(scope.site,"explore") && <TabsContent value="explore">
            {hasHistory && (
              <p className="mb-3 text-xs leading-5 text-muted-foreground">
                {m.path_exploration_uses_collected_raw_f49ea9()} </p>
            )}
            <Suspense fallback={<Skeleton className="h-48 w-full" />}>
              <LazyExplore scope={scope} />
            </Suspense>
          </TabsContent>}
          {canViewSection(scope.site,"retention") && <TabsContent value="retention">
            <Suspense fallback={<Skeleton className="h-48 w-full" />}>
              <LazyRetentionView scope={scope} embedded />
            </Suspense>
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
    queryFn: ({ signal }: { signal: AbortSignal }) => api<DimensionReport>(`/api/sites/${scope.site.id}/reports/events`, { ...reportBody(scope), limit: 20 }, undefined, signal),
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
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      api<GoalReport[]>(`/api/sites/${scope.site.id}/reports/goals`, reportBody(scope), undefined, signal),
  });
  if (query.error) return <ErrorState error={query.error} retry={() => void query.refetch()} />;
  if (query.isPending) return <Skeleton className="h-48" />;
  return (
    <>
      <GoalReportRows
        goals={query.data}
        expanded={expanded}
        onFilter={onFilter}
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
