import { FilterChips } from "../../../../apps/web/src/features/reports/filters";
import { DataTableProvider } from "@evumi/data-table";
import * as m from "../../../../packages/i18n/src/paraglide/messages.js";
import { ReportPanel, type ReportAdapter } from "../../../../apps/web/src/features/reports/report-panel";
import { metricComparisonRange } from "../../../../apps/web/src/lib/metric-comparison";
import type { ReportDimension, DimensionReport as SharedDimensionReport } from "@evumi/shared";
import { OverviewChart } from "../../../../apps/web/src/features/reports/overview-chart";
import type { OverviewCardData } from "../../../../apps/web/src/lib/overview-query";
import { useState } from "react";
import type { Messages } from "../i18n";
import { useEvumi } from "../provider";
import type { ReportState } from "../state";
import { resolveRange, type RangePreset } from "../time";
import type { CardName, DetailSort, Dimension, OverviewSeriesPoint, ReportFilter, ReportScope } from "../types";
import { ErrorState, Panel, Skeleton } from "../ui";
import { evumiReportUrl } from "./open-in-evumi";

import { clientId, useCardQuery, useSiteQuery } from "./query";
import { brandIconUrl } from "./tables";
import { chartSeries } from "./series";

const allowedFilters: readonly Dimension[] = ["source", "channel", "page", "entry_page", "exit_page", "country", "browser"];

const presets: RangePreset[] = ["today", "24h", "7d", "28d", "month", "12mo"];
const presetLabels: Record<RangePreset, keyof Messages> = {
  today: "rangeToday",
  "24h": "range24h",
  "7d": "range7d",
  "28d": "range28d",
  month: "rangeMonth",
  "12mo": "range12mo",
  all: "rangeAll",
};

export function ReportCards({
  siteKey,
  state,
  onStateChange,
  evumiSiteUrl,
}: {
  siteKey: string;
  state: ReportState;
  onStateChange: (next: ReportState) => void;
  evumiSiteUrl?: string;
}) {
  const { messages, timeZone, locale, client } = useEvumi();
  const [metric, setMetric] = useState<keyof Omit<OverviewSeriesPoint, "date">>("visitors");
  const [filters, setFilters] = useState<ReportFilter[]>([]);
  const site = useSiteQuery(siteKey);
  const timezone = timeZone ?? site.data?.timezone ?? "UTC";
  const siteReady = site.isSuccess;
  const isAll = "preset" in state.range && state.range.preset === "all";
  const oldest = resolveRange({ preset: "12mo" }, timezone);
  const firstEvent = useCardQuery(
    siteKey,
    "overview",
    { start: oldest.start, end: oldest.end, interval: "day" },
    siteReady && isAll,
  );
  const awaitingFirstEvent = isAll && firstEvent.isPending;
  const cardsEnabled = siteReady && !awaitingFirstEvent;

  const range = resolveRange(state.range, timezone, Date.now(), firstEvent.data?.firstEvent ?? null);
  const scope: ReportScope = { start: range.start, end: range.end, interval: state.interval ?? range.interval, filters };
  const overview = useCardQuery(siteKey, "overview", scope, cardsEnabled);
  const selection = { period: "preset" in state.range ? state.range.preset : "custom" } as const;
  const compare = metricComparisonRange(selection, { ...scope, interval: scope.interval ?? "day" }, timezone);
  const previous = useCardQuery(siteKey, "overview", compare ?? scope, cardsEnabled && !!compare && overview.isSuccess);
  const siteInfo = { id: siteKey, teamId: `sdk-${clientId(client)}`, domain: site.data?.domain ?? "", timezone, createdAt: 0 };
  const adapter: ReportAdapter = {
    enabled: cardsEnabled,
    locale,
    assetUrl: brandIconUrl,
    request: async (dimension: ReportDimension, options, signal) => client.query(`breakdown/${dimension}` as CardName, { ...scope, ...options, sort: options.sort as DetailSort | undefined }, { signal }) as unknown as SharedDimensionReport,
  };
  const setReportFilter = (dimension: ReportDimension, value: string, missing?: boolean) => {
    if (!allowedFilters.includes(dimension as Dimension)) return;
    setFilters((current) => [...current.filter((filter) => filter.dimension !== dimension).slice(0, 11), { dimension: dimension as Dimension, operator: missing ? "is_not_set" : "is", values: missing ? [] : [value] }]);
  };
  const filterAdapter = {
    locale,
    cacheKey: [clientId(client), scope.start, scope.end, scope.interval, scope.includeImported],
    request: async (dimension: ReportDimension, nextFilters: import("@evumi/shared").ReportFilter[], search: string, signal: AbortSignal) => {
      if (!allowedFilters.includes(dimension as Dimension) || nextFilters.some((filter) => !allowedFilters.includes(filter.dimension as Dimension))) throw new Error("Unsupported report filter");
      return client.query(`breakdown/${dimension}` as CardName, { ...scope, filters: nextFilters as ReportFilter[], search, limit: 100 }, { signal }) as unknown as Promise<SharedDimensionReport>;
    },
  };
  const panels = [
    [{ id: "channel" as const, label: m.channels_c35ffb({}, { locale }) }, { id: "source" as const, label: m.sources_a488e9({}, { locale }) }],
    [{ id: "page" as const, label: m.top_pages_89d9db({}, { locale }) }, { id: "entry_page" as const, label: m.entry_pages_b2fc1f({}, { locale }) }, { id: "exit_page" as const, label: m.exit_pages_68962c({}, { locale }) }],
    [{ id: "country" as const, label: m.countries_0cc659({}, { locale }) }],
    [{ id: "browser" as const, label: m.browsers_e19c3b({}, { locale }) }],
  ];

  if (site.isError) return <ErrorState error={site.error} onRetry={() => void site.refetch()} />;

  return (
    <div className="ev:flex ev:min-w-0 ev:flex-col ev:gap-6">
      <div className="evumi-toolbar">
        {evumiSiteUrl ? <a className="evumi-external" href={evumiReportUrl(evumiSiteUrl, state.range)} target="_blank" rel="noopener noreferrer">{messages.openInEvumi}<span aria-hidden="true"> ↗</span></a> : null}
        <Toolbar state={state} onChange={onStateChange} />
      </div>
      <FilterChips site={siteInfo} selection={selection} filters={filters} onChange={(next) => {
        if (next.length <= 12 && next.every((filter) => allowedFilters.includes(filter.dimension as Dimension))) setFilters(next as ReportFilter[]);
      }} adapter={filterAdapter} />
      {overview.isError ? (
        <Panel><ErrorState error={overview.error} onRetry={() => void overview.refetch()} /></Panel>
      ) : overview.data ? (
        <OverviewChart
          locale={locale}
          site={siteInfo}
          selection={selection}
          metric={metric}
          setMetric={setMetric}
          data={{ ...overview.data, series: chartSeries(overview.data.series, overview.data.seriesInterval ?? scope.interval ?? "day"), range: { ...scope, interval: overview.data.seriesInterval ?? scope.interval ?? "day" }, identity: "sdk", snapshot: "sdk", previous: previous.data, compare, comparisonFailed: previous.isError } as unknown as OverviewCardData}
        />
      ) : <Panel><Skeleton className="ev:h-96" /></Panel>}
      <DataTableProvider locale={locale === "zh-CN" ? "zh" : "en"}><div className="ev:grid ev:min-w-0 ev:gap-6 ev:md:grid-cols-2">
        {panels.map((tabs) => <ReportPanel key={tabs[0]!.id} scope={{ ...scope, site: siteInfo, filters }} tabs={tabs} initial={tabs[0]?.id === "channel" ? "source" : undefined} adapter={adapter} onFilter={setReportFilter} />)}
      </div></DataTableProvider>

    </div>
  );
}

function Toolbar({ state, onChange }: { state: ReportState; onChange: (next: ReportState) => void }) {
  const { messages } = useEvumi();
  const preset = "preset" in state.range ? state.range.preset : "custom";
  return (
    <div className="ev:flex ev:justify-end">
      <details className="evumi-range" onKeyDown={(event) => { if (event.key === "Escape") { event.currentTarget.open = false; event.currentTarget.querySelector("summary")?.focus(); } }}>
        <summary aria-label={messages.rangeLabel}>
          <span aria-hidden="true">◷</span> {preset === "custom" ? messages.rangeLabel : messages[presetLabels[preset]]} <span aria-hidden="true">⌄</span>
        </summary>
        <div className="evumi-range-menu" role="group" aria-label={messages.rangeLabel}>
          {presets.map((value) => (
            <button key={value} type="button" aria-pressed={preset === value} onClick={(event) => {
              onChange({ ...state, range: { preset: value } });
              event.currentTarget.closest("details")!.open = false;
            }}>{messages[presetLabels[value]]}{preset === value ? <span aria-hidden="true">✓</span> : null}</button>
          ))}
        </div>
      </details>
    </div>
  );
}

