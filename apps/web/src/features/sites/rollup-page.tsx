import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Card, CardContent } from "@evumi/ui/components/card";
import { Button } from "@evumi/ui/components/button";
import { Skeleton } from "@evumi/ui/components/skeleton";
import {
  EmptyState,
  ErrorState,
  TrendChart,
  formatExactNumber,
  formatNumber,
  type TrendMetric,
  type TrendPoint,
} from "@evumi/ui";
import { DataTable, type ColumnDef } from "@evumi/data-table";
import { AlertCircle, ArrowLeft, Globe, Info, RefreshCw } from "lucide-react";
import { AppFrame } from "../../components/app-frame";
import { DatePicker } from "../reports/date-picker";
import { api } from "../../lib/api";
import {
  safeReportRange,
  seriesPoints,
  type DateSelection,
} from "../../lib/report-range";
import type { Me } from "../../lib/session";
import { teamSitesLocation } from "../../lib/team-sites";

export type RollupInterval = "minute" | "hour" | "day" | "month";

export type RollupSeriesPoint = {
  date: string;
  visitors: number | null;
  pageviews: number | null;
  visits: number | null;
  viewsPerVisit: number | null;
  bounceRate: number | null;
  visitDuration: number | null;
};

export type RollupSiteRow = {
  siteId: string;
  domain: string;
  name: string;
  timezone: string;
  visitors: number | null;
  visits: number | null;
  pageviews: number | null;
  viewsPerVisit: number | null;
  bounceRate: number | null;
  visitDuration: number | null;
  error?: string;
};

export type TeamRollupResult = {
  teamId: string;
  start: number;
  end: number;
  interval: RollupInterval;
  timezone: string;
  siteCount: number;
  visitorsDeduplicated: false;
  summedVisitors: number | null;
  visits: number | null;
  pageviews: number | null;
  events: number | null;
  viewsPerVisit: number | null;
  bounceRate: number | null;
  visitDuration: number | null;
  firstEvent?: number | null;
  series: RollupSeriesPoint[];
  sites: RollupSiteRow[];
  partial?: boolean;
};

function formatDuration(seconds: number) {
  const whole = Math.round(seconds);
  const minutes = Math.floor(whole / 60);
  return `${minutes}:${String(whole % 60).padStart(2, "0")}`;
}

export function TeamRollupPage({
  me,
  team,
}: {
  me: Me;
  team: Me["teams"][number];
}) {
  const navigate = useNavigate();
  const locale = getLocale();
  const [selection, setSelection] = useState<DateSelection>({ period: "28d" });
  const [metric, setMetric] = useState<TrendMetric>("visitors");
  const [now, setNow] = useState(Date.now);

  const range = useMemo(
    () => safeReportRange(selection, now, "UTC"),
    [selection, now],
  );

  const rollupQuery = useQuery({
    queryKey: [
      "team-rollup",
      team.id,
      range.start,
      range.end,
      range.interval,
      now,
    ],
    queryFn: ({ signal }) =>
      api<TeamRollupResult>(
        `/api/teams/${encodeURIComponent(team.id)}/rollup`,
        {
          start: range.start,
          end: range.end,
          interval: range.interval,
          timezone: "UTC",
        },
        "POST",
        signal,
      ),
  });

  const summedVisitorsLabel = m.team_rollup_summed_visitors();

  const columns = useMemo<ColumnDef<RollupSiteRow>[]>(
    () => [
      {
        accessorKey: "domain",
        header: m.team_rollup_site_column(),
        meta: { align: "left" },
        cell: ({ row }) => {
          const item = row.original;
          return (
            <div className="flex min-w-0 items-center gap-2">
              <Link
                to="/$domain"
                params={{ domain: item.domain }}
                search={{}}
                className="group flex min-w-0 items-center gap-2 hover:text-primary"
              >
                <Globe className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 truncate font-medium">
                  {item.name || item.domain}
                </span>
                {item.name && item.name !== item.domain && (
                  <span className="hidden truncate text-xs text-muted-foreground sm:inline">
                    {item.domain}
                  </span>
                )}
              </Link>
              {item.error && (
                <span
                  title={item.error}
                  className="inline-flex shrink-0 items-center gap-1 rounded bg-destructive/10 px-1.5 py-0.5 text-[11px] font-medium text-destructive"
                >
                  <AlertCircle className="size-3" aria-hidden="true" />
                  {m.team_rollup_site_error()}
                </span>
              )}
            </div>
          );
        },
      },
      {
        accessorKey: "visitors",
        header: m.unique_visitors_716b57(),
        meta: { align: "right", width: 112 },
        cell: ({ row }) => {
          const v = row.original.visitors;
          return v === null ? (
            "—"
          ) : (
            <span title={formatExactNumber(v)}>{formatNumber(v)}</span>
          );
        },
      },
      {
        accessorKey: "visits",
        header: m.total_visits_0339c6(),
        meta: { align: "right", width: 100 },
        cell: ({ row }) => {
          const v = row.original.visits;
          return v === null ? (
            "—"
          ) : (
            <span title={formatExactNumber(v)}>{formatNumber(v)}</span>
          );
        },
      },
      {
        accessorKey: "pageviews",
        header: m.total_pageviews_def2fd(),
        meta: { align: "right", width: 112 },
        cell: ({ row }) => {
          const v = row.original.pageviews;
          return v === null ? (
            "—"
          ) : (
            <span title={formatExactNumber(v)}>{formatNumber(v)}</span>
          );
        },
      },
      {
        accessorKey: "bounceRate",
        header: m.bounce_rate_2ec91d(),
        meta: { align: "right", width: 104 },
        cell: ({ row }) =>
          row.original.bounceRate === null
            ? "—"
            : `${row.original.bounceRate.toFixed(1)}%`,
      },
      {
        accessorKey: "visitDuration",
        header: m.visit_duration_a7d86f(),
        meta: { align: "right", width: 108 },
        cell: ({ row }) =>
          row.original.visitDuration === null
            ? "—"
            : formatDuration(row.original.visitDuration),
      },
    ],
    [locale],
  );

  const data = rollupQuery.data;
  const filledSeries: TrendPoint[] = useMemo(() => {
    if (!data) return [];
    const empty = {
      visitors: 0,
      pageviews: 0,
      visits: 0,
      viewsPerVisit: null,
      bounceRate: null,
      visitDuration: null,
    };
    const chartStart =
      selection.period === "all"
        ? (data.firstEvent ?? Math.max(0, data.end - 30 * 86_400_000))
        : data.start;
    return seriesPoints(
      data.series,
      { start: chartStart, end: data.end, interval: data.interval },
      data.timezone,
      empty,
    );
  }, [data, selection.period]);

  const metrics: {
    id: TrendMetric;
    label: string;
    value: string;
    exact?: string;
  }[] = data
    ? [
        {
          id: "visitors",
          label: summedVisitorsLabel,
          value:
            data.summedVisitors === null
              ? "—"
              : formatNumber(data.summedVisitors),
          exact:
            data.summedVisitors === null
              ? undefined
              : formatExactNumber(data.summedVisitors),
        },
        {
          id: "visits",
          label: m.total_visits_0339c6(),
          value: data.visits === null ? "—" : formatNumber(data.visits),
          exact:
            data.visits === null ? undefined : formatExactNumber(data.visits),
        },
        {
          id: "pageviews",
          label: m.total_pageviews_def2fd(),
          value: data.pageviews === null ? "—" : formatNumber(data.pageviews),
          exact:
            data.pageviews === null
              ? undefined
              : formatExactNumber(data.pageviews),
        },
        {
          id: "viewsPerVisit",
          label: m.views_per_visit_aa3b65(),
          value:
            data.viewsPerVisit === null ? "—" : data.viewsPerVisit.toFixed(2),
        },
        {
          id: "bounceRate",
          label: m.bounce_rate_2ec91d(),
          value:
            data.bounceRate === null ? "—" : `${data.bounceRate.toFixed(1)}%`,
        },
        {
          id: "visitDuration",
          label: m.visit_duration_a7d86f(),
          value:
            data.visitDuration === null
              ? "—"
              : formatDuration(data.visitDuration),
        },
      ]
    : [];

  return (
    <AppFrame
      me={me}
      teamId={team.id}
      onTeamChange={(nextTeamId) => {
        const next = me.teams.find((t) => t.id === nextTeamId);
        if (!next) return;
        void navigate({
          to: "/$teamSlug/rollup",
          params: { teamSlug: next.slug },
          search: {},
        });
      }}
    >
      <div className="grid min-w-0 grid-cols-1 gap-6">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 border-b border-border pb-5">
          <div className="min-w-0 space-y-1">
            <Link
              {...teamSitesLocation(team)}
              className="inline-flex min-h-8 items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              <ArrowLeft className="size-3.5" />
              {m.team_sites_label()}
            </Link>
            <h1 className="truncate text-2xl font-semibold tracking-tight">
              {team.name} · {m.team_rollup_title()}
            </h1>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <DatePicker
              value={selection}
              timezone="UTC"
              allowComparison={false}
              onChange={(next) => {
                setNow(Date.now());
                setSelection(next);
              }}
            />
            <Button
              variant="ghost"
              size="icon"
              className="size-9 text-muted-foreground hover:text-foreground"
              aria-label={m.refresh_analytics_bc87a4()}
              title={m.refresh_analytics_bc87a4()}
              disabled={rollupQuery.isFetching}
              onClick={() => setNow(Date.now())}
            >
              <RefreshCw
                className={`size-4 ${rollupQuery.isFetching ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
            </Button>
          </div>
        </div>

        <div
          role="note"
          className="flex items-start gap-2.5 rounded-[6px] bg-muted px-3.5 py-2.5 text-xs leading-5 text-muted-foreground"
        >
          <Info className="mt-0.5 size-4 shrink-0 text-primary" />
          <span>{m.team_rollup_disclosure()}</span>
        </div>

        {rollupQuery.isPending ? (
          <div className="grid gap-6">
            <Skeleton className="h-96 w-full" />
            <Skeleton className="h-64 w-full" />
          </div>
        ) : rollupQuery.error ? (
          <ErrorState
            error={rollupQuery.error}
            retry={() => void rollupQuery.refetch()}
          />
        ) : !data || data.siteCount === 0 ? (
          <EmptyState
            title={m.team_rollup_empty_title()}
            action={
              <Button asChild variant="outline">
                <Link {...teamSitesLocation(team)}>
                  {m.team_sites_label()}
                </Link>
              </Button>
            }
          >
            {m.team_rollup_empty_help()}
          </EmptyState>
        ) : (
          <>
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
                      onClick={() => setMetric(item.id)}
                    >
                      <span className="whitespace-nowrap text-xs font-medium text-muted-foreground">
                        {item.label}
                      </span>
                      <strong
                        title={item.exact}
                        aria-label={item.exact}
                        className="text-xl leading-7 font-semibold tabular-nums sm:text-2xl"
                      >
                        {item.value}
                      </strong>
                    </Button>
                  </div>
                ))}
              </div>
              <TrendChart
                data={filledSeries}
                metric={metric}
                metricLabel={
                  metric === "visitors" ? summedVisitorsLabel : undefined
                }
                timezone={data.timezone}
                interval={data.interval}
              />
              {data.partial && (
                <p
                  role="status"
                  className="px-5 pb-4 text-xs text-muted-foreground"
                >
                  {m.team_rollup_partial_notice()}
                </p>
              )}
            </Card>

            <Card className="gap-0 py-0">
              <CardContent className="space-y-4 p-4 sm:p-5">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold">
                    {m.team_rollup_sites_heading()}
                  </h2>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {data.siteCount}
                  </span>
                </div>
                <DataTable
                  data={data.sites}
                  columns={columns}
                  minWidth={640}
                  label={m.team_rollup_sites_heading()}
                />
              </CardContent>
            </Card>
          </>
        )}
      </div>
    </AppFrame>
  );
}
