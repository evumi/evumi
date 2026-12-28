import * as m from "@evumi/i18n/messages";
import { createFileRoute, notFound, Outlet, redirect, useParams, type SearchSchemaInput } from "@tanstack/react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import {
  canFilterDimension,
  canViewSection,
  type DimensionReport,
  type OverviewCard,
  type ReportDimension,
  type ReportFilter,
  type ShareLinkAccess,
  type Site,
} from "@evumi/shared";
import { Card, CardContent } from "@evumi/ui/components/card";
import { Button } from "@evumi/ui/components/button";
import { Input } from "@evumi/ui/components/input";
import { Label } from "@evumi/ui/components/label";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { EmptyState, ErrorState } from "@evumi/ui";
import {
  CalendarDays,
  Eye,
  EyeOff,
  Filter,
  Globe,
  Lock,
  RefreshCw,
} from "lucide-react";
import { SiteScreen } from "../features/site-screen";
import { OverviewChart, type OverviewMetric } from "../features/reports/overview-chart";
import { ReportPanel, type ReportAdapter, type Scope } from "../features/reports/report-panel";
import { FilterChips } from "../features/reports/filters";
import { DatePicker } from "../features/reports/date-picker";
import { AppFrame } from "../components/app-frame";
import { EvumiBrand } from "../components/evumi-brand";
import { readThemePreference } from "../components/theme-menu";
import { api, ApiError } from "../lib/api";
import { noIndexHead } from "../lib/route-meta";
import { canonicalSiteLocation, isPublicSiteShareId, settingSections, siteRouteOptions, type SiteView } from "../lib/site-routes";
import { validateSiteSearch, type EmbedTheme, type SiteSearch } from "../lib/site-search";
import { periods, safeDateSelection, safeReportRange, type DateSelection, type Period } from "../lib/report-range";
import type { OverviewCardData } from "../lib/overview-query";

export type { EmbedTheme };
export type ShareRouteSearch = SiteSearch;

const EMBED_STYLE = `
html[data-evumi-embed="true"] header,
html[data-evumi-embed="true"] footer {
  display: none !important;
}
html[data-evumi-embed="true"] main {
  padding-top: 16px !important;
  padding-bottom: 16px !important;
}
`;

export const Route = createFileRoute("/share/$publicSiteId")({
  head: noIndexHead,
  validateSearch: (
    s: Record<string, unknown> & SearchSchemaInput,
  ): ShareRouteSearch => validateSiteSearch(s, settingSections),
  search: siteRouteOptions.search,
  beforeLoad: ({ params, search, location }) => {
    if (!/^[a-z0-9]{6,64}$/.test(params.publicSiteId || "")) throw notFound();
    if (isPublicSiteShareId(params.publicSiteId)) {
      if (location.pathname !== `/share/${params.publicSiteId}` || search.view !== "overview") {
        const destination = canonicalSiteLocation(location.pathname, search);
        if (!destination) throw notFound();
        if (destination.href !== location.pathname + location.searchStr) {
          throw redirect({ href: destination.href, replace: true });
        }
      }
    } else if (location.pathname !== `/share/${params.publicSiteId}`) {
      throw notFound();
    }
  },
  component: SharePage,
});

function useEmbedAndTheme(embed: boolean, theme?: EmbedTheme) {
  useEffect(() => {
    if (typeof document === "undefined") return;
    if (embed) {
      document.documentElement.setAttribute("data-evumi-embed", "true");
    } else {
      document.documentElement.removeAttribute("data-evumi-embed");
    }
    return () => {
      document.documentElement.removeAttribute("data-evumi-embed");
    };
  }, [embed]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const requested = theme ?? (embed ? "system" : undefined);
    if (!requested) return;

    const media =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    const apply = () => {
      const dark =
        requested === "dark" || (requested === "system" && !!media?.matches);
      document.documentElement.classList.toggle("dark", dark);
    };
    apply();
    if (requested === "system" && media) {
      media.addEventListener("change", apply);
    }
    return () => {
      if (requested === "system" && media) {
        media.removeEventListener("change", apply);
      }
      // Restore the user's saved theme preference without overwriting localStorage.
      const saved = readThemePreference();
      const restoredDark =
        saved === "dark" || (saved === "system" && !!media?.matches);
      document.documentElement.classList.toggle("dark", restoredDark);
    };
  }, [embed, theme]);
}

function SharePage() {
  const { publicSiteId, view } = useParams({ strict: false }) as { publicSiteId: string; view?: SiteView };
  const search = Route.useSearch();
  const isEmbed = search.embed === true;

  useEmbedAndTheme(isEmbed, search.theme);

  const embedStyleNode = isEmbed ? (
    <style dangerouslySetInnerHTML={{ __html: EMBED_STYLE }} />
  ) : null;

  // Standard 6-char public site slugs are never named share links (which are 12 chars).
  // Skipping the /api/share-links probe avoids a blocking 404 RTT on load and every switch back to Overview.
  if (isPublicSiteShareId(publicSiteId)) {
    return (
      <>
        {embedStyleNode}
        <SiteScreen view={view ?? "overview"} />
        <Outlet />
      </>
    );
  }

  return (
    <>
      <NamedShareLinkPage
        key={publicSiteId}
        publicSiteId={publicSiteId}
        search={search}
        isEmbed={isEmbed}
        embedStyleNode={embedStyleNode}
      />
      <Outlet />
    </>
  );
}

function NamedShareLinkPage({
  publicSiteId,
  search,
  isEmbed,
  embedStyleNode,
}: {
  publicSiteId: string;
  search: ShareRouteSearch;
  isEmbed: boolean;
  embedStyleNode: ReactNode;
}) {
  const linkQuery = useQuery({
    queryKey: ["share-link-access", publicSiteId],
    queryFn: () =>
      api<ShareLinkAccess>(
        `/api/share-links/${encodeURIComponent(publicSiteId)}`,
      ),
    retry: false,
  });

  if (linkQuery.isPending) {
    return (
      <>
        {embedStyleNode}
        {isEmbed ? (
          <div className="mx-auto max-w-6xl px-3 py-4 sm:px-6">
            <Skeleton className="h-96 w-full" />
          </div>
        ) : (
          <AppFrame>
            <Skeleton className="h-96 w-full" />
          </AppFrame>
        )}
      </>
    );
  }

  // Not a named share link: fall back to the site's standard public share page.
  if (linkQuery.error instanceof ApiError && linkQuery.error.status === 404) {
    return (
      <>
        {embedStyleNode}
        <SiteScreen />
      </>
    );
  }

  if (linkQuery.error) {
    const content = (
      <ErrorState
        error={linkQuery.error}
        retry={() => void linkQuery.refetch()}
      />
    );
    return (
      <>
        {embedStyleNode}
        {isEmbed ? (
          <div className="mx-auto max-w-6xl px-3 py-4 sm:px-6">{content}</div>
        ) : (
          <AppFrame>{content}</AppFrame>
        )}
      </>
    );
  }

  const access = linkQuery.data;

  if (isEmbed && !access.allowEmbed) {
    return (
      <>
        {embedStyleNode}
        <div className="mx-auto max-w-6xl px-3 py-8 sm:px-6">
          <EmptyState title={m.share_links_embed_disabled_title()}>
            {m.share_links_embed_disabled_help()}
          </EmptyState>
        </div>
      </>
    );
  }

  if (access.requiresPassword && !access.unlocked) {
    return (
      <>
        {embedStyleNode}
        <ShareLinkUnlock
          slug={access.slug}
          name={access.name}
          embed={isEmbed}
          onUnlocked={() => void linkQuery.refetch()}
        />
      </>
    );
  }

  if (!access.site) {
    return (
      <>
        {embedStyleNode}
        <AppFrame>
          <EmptyState title={m.site_not_found_or_access_67525f()}>
            {m.private_sites_are_available_only_d917bf()}
          </EmptyState>
        </AppFrame>
      </>
    );
  }

  return (
    <>
      {embedStyleNode}
      <SharedLinkDashboard
        key={access.slug}
        access={access}
        site={access.site}
        embed={isEmbed}
        initialSelection={{
          period: (access.lockedPeriod as Period | null) || search.period || "today",
          from: search.from,
          to: search.to,
        }}
      />
    </>
  );
}

function ShareLinkUnlock({
  slug,
  name,
  embed,
  onUnlocked,
}: {
  slug: string;
  name: string;
  embed: boolean;
  onUnlocked: () => void;
}) {
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  const unlock = useMutation({
    mutationFn: () =>
      api<{ unlocked: true }>(
        `/api/share-links/${encodeURIComponent(slug)}/unlock`,
        { password },
        "POST",
      ),
    onSuccess: () => {
      setPassword("");
      onUnlocked();
    },
  });

  return (
    <div className="mx-auto flex min-h-[70dvh] max-w-sm flex-col justify-center px-4 py-10">
      {!embed && (
        <div className="mb-8 flex justify-center">
          <EvumiBrand subtitle />
        </div>
      )}
      <Card className="gap-0 py-0">
        <CardContent className="space-y-5 p-6">
          <div className="space-y-1.5">
            <div className="flex items-center gap-2 text-muted-foreground">
              <Lock className="size-4 shrink-0" />
              <span className="truncate text-xs font-medium">{name}</span>
            </div>
            <h1 className="text-xl font-semibold tracking-tight">
              {m.share_links_unlock_title()}
            </h1>
            <p className="text-sm leading-6 text-muted-foreground">
              {m.share_links_unlock_description()}
            </p>
          </div>

          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              unlock.mutate();
            }}
          >
            <div className="space-y-2">
              <Label htmlFor="share-unlock-password">
                {m.share_links_badge_password()}
              </Label>
              <div className="relative">
                <Input
                  id="share-unlock-password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="current-password"
                  autoFocus
                  required
                  value={password}
                  maxLength={128}
                  className="min-h-11 pr-11"
                  onChange={(e) => setPassword(e.target.value)}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="absolute top-1/2 right-1 size-9 -translate-y-1/2 text-muted-foreground"
                  aria-label={
                    showPassword
                      ? m.share_links_hide_password()
                      : m.share_links_show_password()
                  }
                  onClick={() => setShowPassword((v) => !v)}
                >
                  {showPassword ? (
                    <EyeOff className="size-4" />
                  ) : (
                    <Eye className="size-4" />
                  )}
                </Button>
              </div>
            </div>

            {unlock.error && (
              <p role="alert" className="text-sm text-destructive">
                {unlock.error.message}
              </p>
            )}

            <Button
              type="submit"
              className="min-h-11 w-full"
              disabled={unlock.isPending || !password}
            >
              {unlock.isPending
                ? m.share_links_unlocking()
                : m.share_links_unlock_button()}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

function SharedLinkDashboard({
  access,
  site,
  embed,
  initialSelection,
}: {
  access: ShareLinkAccess;
  site: Site;
  embed: boolean;
  initialSelection: DateSelection;
}) {
  const [selection, setSelection] = useState<DateSelection>(initialSelection);
  const [metric, setMetric] = useState<OverviewMetric>("visitors");
  const [filters, setFilters] = useState<ReportFilter[]>([]);
  const [now, setNow] = useState(Date.now);

  const effectiveSelection: DateSelection = access.lockedPeriod
    ? { period: access.lockedPeriod as Period }
    : safeDateSelection(selection, now, site.timezone);
  const range = safeReportRange(effectiveSelection, now, site.timezone);

  const scope: Scope = {
    site,
    ...range,
    includeImported: true,
    filters,
    refreshAt: now,
  };

  const baseApi = `/api/share-links/${encodeURIComponent(access.slug)}/reports`;

  const overviewQuery = useQuery({
    queryKey: [
      "share-link-overview",
      access.slug,
      range.start,
      range.end,
      range.interval,
      filters,
      now,
    ],
    queryFn: ({ signal }) =>
      api<OverviewCard>(
        `${baseApi}/overview`,
        {
          start: range.start,
          end: range.end,
          interval: range.interval,
          filters,
          includeImported: true,
        },
        "POST",
        signal,
      ),
  });

  const currentVisitorsQuery = useQuery({
    queryKey: ["share-link-current-visitors", access.slug],
    enabled: !!site.publicSettings?.sections.realtime,
    refetchInterval: 15_000,
    queryFn: ({ signal }) =>
      api<{ currentVisitors: number }>(
        `${baseApi}/current-visitors`,
        {},
        "POST",
        signal,
      ),
  });

  const adapter: ReportAdapter = {
    request: (dimension, options, signal) =>
      api<DimensionReport>(
        `${baseApi}/breakdown/${encodeURIComponent(dimension)}`,
        {
          start: range.start,
          end: range.end,
          interval: range.interval,
          filters,
          includeImported: true,
          ...options,
        },
        "POST",
        signal,
      ),
  };

  const filterAdapter = {
    cacheKey: [access.slug, range.start, range.end, range.interval],
    request: (
      dimension: ReportDimension,
      nextFilters: ReportFilter[],
      searchText: string,
      signal: AbortSignal,
    ) =>
      api<DimensionReport>(
        `${baseApi}/breakdown/${encodeURIComponent(dimension)}`,
        {
          start: range.start,
          end: range.end,
          interval: range.interval,
          filters: nextFilters,
          includeImported: true,
          search: searchText,
          limit: 100,
        },
        "POST",
        signal,
      ),
  };

  const addFilter = (
    dimension: ReportDimension,
    value: string,
    missing?: boolean,
  ) => {
    if (!canFilterDimension(site, dimension)) return;
    setFilters((prev) => [
      ...prev.filter((f) => f.dimension !== dimension).slice(0, 11),
      {
        dimension,
        operator: missing ? "is_not_set" : "is",
        values: missing ? [] : [value],
      },
    ]);
  };

  const lockedPeriodLabel = access.lockedPeriod
    ? (periods.find((p) => p.id === access.lockedPeriod)?.label ??
      access.lockedPeriod)
    : null;

  const overviewData: OverviewCardData | undefined = overviewQuery.data
    ? {
        ...overviewQuery.data,
        range: {
          start:
            effectiveSelection.period === "all"
              ? (overviewQuery.data.firstEvent ?? range.end - 86_400_000)
              : range.start,
          end: range.end,
          interval: overviewQuery.data.seriesInterval ?? range.interval,
        },
        identity: `share:${access.slug}`,
        snapshot: `share:${access.slug}:${now}`,
        previous: undefined,
        compare: undefined,
        comparisonFailed: false,
      }
    : undefined;

  const body = (
    <div className="grid min-w-0 grid-cols-1 gap-6">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2 sm:gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <Globe className="size-4 shrink-0 text-muted-foreground" />
            <h1 className="truncate text-base font-semibold" title={site.domain}>
              {site.domain}
            </h1>
          </div>
          <span className="truncate rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground">
            {access.name}
          </span>
          {currentVisitorsQuery.data && (
            <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
              <span
                className={`size-1.5 rounded-full ${currentVisitorsQuery.data.currentVisitors ? "bg-success" : "bg-muted-foreground/50"}`}
              />
              {currentVisitorsQuery.data.currentVisitors}
              <span className="hidden sm:inline">{m.current_visitors_c34913()}</span>
            </span>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {access.lockedSegment && (
            <span className="inline-flex min-h-9 items-center gap-1.5 rounded-md bg-muted px-2.5 text-xs font-medium text-foreground">
              <Filter className="size-3.5 text-muted-foreground" />
              {access.lockedSegment.name}
            </span>
          )}
          {lockedPeriodLabel ? (
            <span className="inline-flex min-h-9 items-center gap-1.5 rounded-md bg-muted px-2.5 text-xs font-medium text-foreground">
              <CalendarDays className="size-3.5 text-muted-foreground" />
              {lockedPeriodLabel}
            </span>
          ) : (
            <DatePicker
              value={effectiveSelection}
              timezone={site.timezone}
              allowComparison={false}
              onChange={(next) => setSelection(next)}
            />
          )}
        </div>
      </div>

      <FilterChips
        site={site}
        selection={effectiveSelection}
        filters={filters}
        onChange={(next) =>
          setFilters(
            next.filter((f): f is ReportFilter => f.dimension !== "segment"),
          )
        }
        adapter={filterAdapter}
      />

      {overviewQuery.error ? (
        <ErrorState
          error={overviewQuery.error}
          retry={() => void overviewQuery.refetch()}
        />
      ) : !overviewData ? (
        <Skeleton className="h-96 w-full" />
      ) : (
        <OverviewChart
          data={overviewData}
          selection={effectiveSelection}
          site={site}
          metric={metric}
          setMetric={setMetric}
          annotations={false}
        />
      )}

      <div className="grid min-w-0 grid-cols-1 items-stretch gap-6 md:grid-cols-2">
        {canViewSection(site, "sources") && (
          <ReportPanel
            scope={scope}
            adapter={adapter}
            initial="source"
            onFilter={addFilter}
            tabs={[
              { id: "channel", label: m.channels_c35ffb() },
              { id: "source", label: m.sources_a488e9() },
              { id: "utm_campaign", label: m.campaigns_dc4fb5() },
              { id: "utm_source", label: m.utm_source_4ef45a() },
              { id: "utm_medium", label: m.utm_medium_2ed975() },
              { id: "utm_content", label: m.utm_content_fb9d3d() },
              { id: "utm_term", label: m.utm_term_3ad242() },
            ]}
          />
        )}
        {canViewSection(site, "pages") && (
          <ReportPanel
            scope={scope}
            adapter={adapter}
            onFilter={addFilter}
            tabs={[
              { id: "page", label: m.top_pages_89d9db() },
              { id: "entry_page", label: m.entry_pages_b2fc1f() },
              { id: "exit_page", label: m.exit_pages_68962c() },
            ]}
          />
        )}
        {canViewSection(site, "geography") && (
          <ReportPanel
            scope={scope}
            adapter={adapter}
            onFilter={addFilter}
            tabs={[
              { id: "map", label: m.map_41ab2e() },
              { id: "country", label: m.countries_0cc659() },
              { id: "region", label: m.regions_0b5daa() },
              { id: "city", label: m.cities_ed84a1() },
            ]}
          />
        )}
        {canViewSection(site, "devices") && (
          <ReportPanel
            scope={scope}
            adapter={adapter}
            onFilter={addFilter}
            tabs={[
              { id: "browser", label: m.browsers_e19c3b() },
              { id: "os", label: m.operating_systems_360480() },
              { id: "device", label: m.devices_e15064() },
            ]}
          />
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-muted-foreground">
        <span>{m.site_timezone_label({ timezone: site.timezone })}</span>
        <Button
          variant="ghost"
          size="sm"
          className="gap-1.5 text-xs text-muted-foreground"
          disabled={overviewQuery.isFetching}
          onClick={() => setNow(Date.now())}
        >
          <RefreshCw className="size-3" />
          {m.refresh_analytics_bc87a4()}
        </Button>
      </div>
    </div>
  );

  if (embed) {
    return (
      <main id="main" className="mx-auto max-w-6xl px-3 py-4 sm:px-6">
        {body}
      </main>
    );
  }
  return <AppFrame me={null}>{body}</AppFrame>;
}
