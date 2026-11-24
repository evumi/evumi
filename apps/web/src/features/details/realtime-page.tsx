import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import { useQueries, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { canViewSection, breakdownCard, type Site, type DashboardFilter, type OverviewCard, type DetailReport, type DimensionReport, type ReportDimension } from "@evumi/shared";
import { GlobeMap, countryCentroid, type GlobeLocation } from "@evumi/ui/components/globe-map";
import { Tabs, TabsList, TabsTrigger } from "@evumi/ui/components/tabs";
import { Card, CardContent } from "@evumi/ui/components/card";
import { Button } from "@evumi/ui/components/button";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { ErrorState, formatNumber } from "@evumi/ui";
import { Pause, Play, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { onReportResume, reportBody, reportQueryOptions, siteReportQuery } from "../../lib/report-query";
import { BrandIcon } from "../reports/brand-icon";
import { ReportRows } from "../reports/report-panel";

export function RealtimePage({ site, filters, onFilter }: { site: Site; filters: DashboardFilter[]; onFilter: (d: ReportDimension, v: string) => void }) {
  const client = useQueryClient();
  const [paused, setPaused] = useState(false);
  const [level, setLevel] = useState<"city" | "country">("city");
  const [now, setNow] = useState(Date.now);
  // Start the next cycle only after the previous one settles, so slow cards never overlap.
  const refresh = () => { if (!client.isFetching({ predicate: siteReportQuery(site) })) setNow(Date.now()); };
  useEffect(() => {
    if (paused) return;
    const timer = setInterval(() => { if (!document.hidden) refresh(); }, 10000);
    const stopResume = onReportResume(refresh);
    return () => { clearInterval(timer); stopResume(); };
  }, [paused, client, site.id, site.teamId]);
  const scope = { site, start: now - 30 * 60000, end: now, filters, interval: "minute" as const, includeImported: false, refreshWindow: "realtime-30m" };
  const body = reportBody(scope);
  const dimension = (d: "country" | "source" | "page" | "city", limit: number, enabled = true) => {
    const { path } = breakdownCard(d);
    return {
      ...reportQueryOptions<DimensionReport>(client, scope, `realtime${path}`, [limit]),
      queryFn: ({ signal }: { signal: AbortSignal }) => api<DimensionReport>(`/api/sites/${site.id}${path}`, { ...body, limit }, undefined, signal),
      enabled,
    };
  };
  const [overview, feed, country, source, page, city] = useQueries({ queries: [
    { ...reportQueryOptions<OverviewCard>(client, scope, "realtime-overview"), queryFn: ({ signal }: { signal: AbortSignal }) => api<OverviewCard>(`/api/sites/${site.id}/reports/overview`, body, undefined, signal) },
    { ...reportQueryOptions<DetailReport>(client, scope, "realtime-activity"), queryFn: ({ signal }: { signal: AbortSignal }) => api<DetailReport>(`/api/sites/${site.id}/reports/realtime/activity`, { ...body, limit: 100 }, undefined, signal) },
    dimension("country", 250, canViewSection(site, "geography")),
    dimension("source", 9, canViewSection(site, "sources")),
    dimension("page", 9, canViewSection(site, "pages")),
    dimension("city", 100, canViewSection(site, "geography") && level === "city"),
  ] });
  const minuteCounts = new Map(overview.data?.series.map(x => [x.date, x.visitors]));
  const minutes = overview.data ? Array.from({ length: 30 }, (_, i) => {
    const at = Math.floor(now / 60000) * 60000 - (29 - i) * 60000;
    return { date: String(at), visitors: minuteCounts.get(String(at)) || 0 };
  }) : [];
  const max = Math.max(1, ...minutes.map(x => x.visitors));
  const locations = level === "city" ? city : country;
  const breakdowns = [
    { dimension: "country" as const, title: m.geography_cc8cc0(), section: "geography", query: country },
    { dimension: "source" as const, title: m.sources_a488e9(), section: "sources", query: source },
    { dimension: "page" as const, title: m.pages_452c7b(), section: "pages", query: page },
  ];
  return <section>
    <div className="mb-5 flex items-center justify-between"><div><h1 className="text-2xl font-semibold">{m.realtime_c69ec2()}</h1><p className="mt-1 text-sm text-muted-foreground">{m.last_30_minutes_5b6c6a()} {paused ? m.auto_refresh_paused_d7ebaf() : m.updates_every_10_seconds_922afd()}</p></div><Button size="36" variant="outline" iconLeft={paused ? <Play /> : <Pause />} onClick={() => { if (paused) refresh(); setPaused(p => !p); }}>{paused ? m.resume_7c9691() : m.pause_8d12fc()}</Button></div>
    <div className="grid gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
      <div className="space-y-4">
        <Card className="gap-0 py-0"><CardContent className="p-5">
          {overview.error ? <QueryError query={overview} /> : <><p className="text-xs text-muted-foreground">{m.unique_visitors_in_the_last_b0a906()}</p><div className="my-2 flex items-center gap-3 text-4xl font-semibold tabular-nums">{overview.data ? formatNumber(overview.data.visitors) : "—"}<span className="size-2 rounded-full bg-success" /></div><div className="flex h-12 items-end gap-1" aria-label={m.unique_visitors_per_minute_501f75()}>{minutes.map(p => <div key={p.date} title={`${new Date(Number(p.date)).toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" })}: ${p.visitors}`} className="min-w-0 flex-1 rounded-t-sm bg-primary" style={{ height: `${p.visitors / max * 100}%` }} />)}</div></>}
        </CardContent></Card>
        <div className="h-[360px] overflow-y-auto rounded-md bg-card lg:h-[420px]"><h2 className="sticky top-0 z-10 border-b border-border bg-card px-4 py-3 text-sm font-medium">{m.latest_activity_2cc8c6()}</h2>
          {feed.error ? <QueryError query={feed} /> : feed.isPending ? <Skeleton className="m-4 h-64" /> : feed.data.rows.length ? feed.data.rows.map(r => <div key={r.id} className="border-b border-border/60 px-4 py-3 last:border-0"><div className="flex items-center justify-between gap-2"><span title={r.name} className="truncate text-sm">{r.name}</span><div className="flex shrink-0 gap-1.5"><BrandIcon kind="os" name={r.os || ""} /><BrandIcon kind="browser" name={r.browser || ""} /><BrandIcon kind="device" name={r.device || ""} /></div></div><p className="mt-1 text-xs text-muted-foreground">{Math.max(0, Math.floor((now - r.startedAt!) / 60000)) || m.just_now_de6785()}{now - r.startedAt! >= 60000 ? m.minutes_ago_f8083e() : ""}{r.city ? ` · ${r.city}` : r.country ? ` · ${r.country}` : ""}</p></div>) : <p className="px-4 py-12 text-center text-sm text-muted-foreground">{m.no_activity_in_the_last_2a8606()}</p>}
        </div>
      </div>
      {canViewSection(site, "geography") && <Card className="min-w-0 gap-0 py-0"><CardContent className="p-5"><Tabs value={level} onValueChange={v => setLevel(v as typeof level)} className="mb-4"><TabsList><TabsTrigger value="city">{m.cities_ed84a1()}</TabsTrigger><TabsTrigger value="country">{m.countries_0cc659()}</TabsTrigger></TabsList></Tabs>{locations.error ? <QueryError query={locations} /> : locations.data ? <GlobeMap locations={globeLocations(locations.data, level)} onSelect={l => onFilter(level, l.key.split(":").pop()!)} /> : <Skeleton className="h-80" />}<p className="mt-3 text-right text-[10px] text-muted-foreground">{m.city_locations_are_approximate_natural_7f6500()} <a href="https://db-ip.com" target="_blank" rel="noreferrer" className="hover:underline">IP Geolocation by DB-IP</a></p></CardContent></Card>}
    </div>
    <div className="mt-4 grid gap-4 md:grid-cols-3">{breakdowns.filter(card => canViewSection(site, card.section)).map(card => <Card key={card.dimension} className="min-w-0 gap-0 py-0"><CardContent className="p-4"><h2 className="mb-2 text-sm font-medium">{card.title}</h2>{card.query.error ? <QueryError query={card.query} /> : card.query.data ? <ReportRows domain={site.domain} data={card.query.data} dimension={card.dimension} onFilter={onFilter} /> : <Skeleton className="h-48" />}</CardContent></Card>)}</div>
    <p className="mt-4 flex items-center justify-end gap-2 text-xs text-muted-foreground"><RefreshCw className="size-3" />{overview.dataUpdatedAt ? m.updated_at_value_50f2ee({ p0: new Date(overview.dataUpdatedAt).toLocaleTimeString(getLocale()) }) : m.connecting_694186()}</p>
  </section>;
}
function QueryError({ query }: { query: Pick<UseQueryResult<unknown>, "error" | "refetch"> }) {
  return <ErrorState error={query.error} retry={() => void query.refetch()} />;
}
/** Bubbles use visitor counts from the selected card; positions are approximate. */
function globeLocations(data: DimensionReport, level: "city" | "country"): GlobeLocation[] {
  const names = new Intl.DisplayNames([getLocale()], { type: "region" });
  if (level === "city") return data.rows.flatMap(r => !r.missing && r.latitude != null && r.longitude != null && r.visitors ? [{ key: `city:${r.name}`, label: r.country ? `${r.name}, ${r.country}` : r.name, latitude: r.latitude, longitude: r.longitude, visitors: r.visitors }] : []);
  return data.rows.flatMap(r => { const c = countryCentroid(r.name); return c && r.visitors ? [{ key: `country:${r.name}`, label: names.of(r.name) || r.name, longitude: c[0], latitude: c[1], visitors: r.visitors }] : []; });
}
