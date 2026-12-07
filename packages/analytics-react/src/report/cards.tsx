import { FilterChips } from "../../../../apps/web/src/features/reports/filters";
import { DataTableProvider } from "@evumi/data-table";
import * as m from "../../../../packages/i18n/src/paraglide/messages.js";
import { ReportPanel, type ReportAdapter } from "../../../../apps/web/src/features/reports/report-panel";
import { metricComparisonRange } from "../../../../apps/web/src/lib/metric-comparison";
import type { ReportDimension, DimensionReport as SharedDimensionReport } from "@evumi/shared";
import { OverviewChart } from "../../../../apps/web/src/features/reports/overview-chart";
import type { OverviewCardData } from "../../../../apps/web/src/lib/overview-query";
import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import type { Messages } from "../i18n";
import { useEvumi } from "../provider";
import type { ReportState } from "../state";
import { resolveRange, type RangePreset } from "../time";
import type { CardName, DetailSort, Dimension, OverviewSeriesPoint, ReportFilter, ReportScope } from "../types";
import { ErrorState, Panel, Skeleton } from "../ui";
import { evumiReportUrl } from "./open-in-evumi";

import { clientId, useCardQuery, useSiteQuery } from "./query";
import { chartSeries } from "./series";

declare const __EVUMI_BRAND_ICONS__: Record<string, string> | undefined;
const brandIconUrl = (file: string) => {
  try {
    return __EVUMI_BRAND_ICONS__?.[file];
  } catch {
    return undefined;
  }
};

const allowedFilters: readonly Dimension[] = [
  "channel",
  "source",
  "utm_campaign",
  "utm_source",
  "utm_medium",
  "utm_content",
  "utm_term",
  "page",
  "entry_page",
  "exit_page",
  "country",
  "region",
  "city",
  "browser",
  "os",
  "device",
];

const filterDimensionLabels: { id: Dimension; label: keyof Messages }[] = [
  { id: "source", label: "dimensionSource" },
  { id: "channel", label: "dimensionChannel" },
  { id: "utm_campaign", label: "dimensionUtmCampaign" },
  { id: "utm_source", label: "dimensionUtmSource" },
  { id: "utm_medium", label: "dimensionUtmMedium" },
  { id: "utm_content", label: "dimensionUtmContent" },
  { id: "utm_term", label: "dimensionUtmTerm" },
  { id: "page", label: "dimensionPage" },
  { id: "entry_page", label: "dimensionEntryPage" },
  { id: "exit_page", label: "dimensionExitPage" },
  { id: "country", label: "dimensionCountry" },
  { id: "region", label: "dimensionRegion" },
  { id: "city", label: "dimensionCity" },
  { id: "browser", label: "dimensionBrowser" },
  { id: "os", label: "dimensionOs" },
  { id: "device", label: "dimensionDevice" },
];

const filterOperators: { id: ReportFilter["operator"]; label: keyof Messages }[] = [
  { id: "is", label: "operatorIs" },
  { id: "is_not", label: "operatorIsNot" },
  { id: "contains", label: "operatorContains" },
  { id: "does_not_contain", label: "operatorDoesNotContain" },
  { id: "is_set", label: "operatorIsSet" },
  { id: "is_not_set", label: "operatorIsNotSet" },
];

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
  const previous = useCardQuery(siteKey, "metrics", compare ? { ...scope, ...compare } : scope, cardsEnabled && !!compare && overview.isSuccess);
  const siteInfo = { id: siteKey, teamId: `sdk-${clientId(client)}`, domain: site.data?.domain ?? "", timezone, createdAt: 0 };
  const adapter: ReportAdapter = {
    enabled: cardsEnabled,
    locale,
    assetUrl: brandIconUrl,
    request: async (dimension: ReportDimension, options, signal) => client.query(`breakdown/${dimension}` as CardName, { ...scope, ...options, sort: options.sort as DetailSort | undefined }, { signal }) as unknown as SharedDimensionReport,
  };
  const applyFilter = (filter: ReportFilter) => {
    if (!allowedFilters.includes(filter.dimension)) return;
    setFilters((current) => [...current.filter((f) => f.dimension !== filter.dimension).slice(0, 11), filter]);
  };
  const setReportFilter = (dimension: ReportDimension, value: string, missing?: boolean) => {
    if (!allowedFilters.includes(dimension as Dimension)) return;
    applyFilter({ dimension: dimension as Dimension, operator: missing ? "is_not_set" : "is", values: missing ? [] : [value] });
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
    [
      { id: "channel" as const, label: m.channels_c35ffb({}, { locale }) },
      { id: "source" as const, label: m.sources_a488e9({}, { locale }) },
      { id: "utm_campaign" as const, label: m.campaigns_dc4fb5({}, { locale }) },
      { id: "utm_source" as const, label: m.utm_source_4ef45a({}, { locale }) },
      { id: "utm_medium" as const, label: m.utm_medium_2ed975({}, { locale }) },
      { id: "utm_content" as const, label: m.utm_content_fb9d3d({}, { locale }) },
      { id: "utm_term" as const, label: m.utm_term_3ad242({}, { locale }) },
    ],
    [
      { id: "page" as const, label: m.top_pages_89d9db({}, { locale }) },
      { id: "entry_page" as const, label: m.entry_pages_b2fc1f({}, { locale }) },
      { id: "exit_page" as const, label: m.exit_pages_68962c({}, { locale }) },
    ],
    [
      { id: "country" as const, label: m.countries_0cc659({}, { locale }) },
      { id: "region" as const, label: m.regions_0b5daa({}, { locale }) },
      { id: "city" as const, label: m.cities_ed84a1({}, { locale }) },
    ],
    [
      { id: "browser" as const, label: m.browsers_e19c3b({}, { locale }) },
      { id: "os" as const, label: m.operating_systems_360480({}, { locale }) },
      { id: "device" as const, label: m.devices_e15064({}, { locale }) },
    ],
  ];

  if (site.isError) return <ErrorState error={site.error} onRetry={() => void site.refetch()} />;

  return (
    <div className="ev:flex ev:min-w-0 ev:flex-col ev:gap-6">
      <div className="evumi-toolbar">
        {evumiSiteUrl ? <a className="evumi-external" href={evumiReportUrl(evumiSiteUrl, state.range)} target="_blank" rel="noopener noreferrer">{messages.openInEvumi}<span aria-hidden="true"> ↗</span></a> : null}
        <AddFilterMenu
          siteKey={siteKey}
          scope={scope}
          disabled={!cardsEnabled || filters.length >= 12}
          onAdd={applyFilter}
        />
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

function AddFilterMenu({
  siteKey,
  scope,
  disabled,
  onAdd,
}: {
  siteKey: string;
  scope: ReportScope;
  disabled: boolean;
  onAdd: (filter: ReportFilter) => void;
}) {
  const { messages, client } = useEvumi();
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const [selected, setSelected] = useState<Dimension | null>(null);
  const [operator, setOperator] = useState<ReportFilter["operator"]>("is");
  const [value, setValue] = useState("");
  const existsOp = operator === "is_set" || operator === "is_not_set";

  const suggestions = useQuery({
    queryKey: ["evumi", clientId(client), siteKey, "filter-menu", selected, scope.start, scope.end, scope.filters, value],
    enabled: !!selected && !existsOp,
    queryFn: ({ signal }) =>
      client.query(
        `breakdown/${selected!}` as CardName,
        {
          start: scope.start,
          end: scope.end,
          interval: scope.interval,
          filters: scope.filters?.filter((f) => f.dimension !== selected),
          search: value || undefined,
          limit: 25,
        },
        { signal },
      ) as Promise<import("../types").DimensionReport>,
  });

  const close = () => {
    setSelected(null);
    setOperator("is");
    setValue("");
    if (detailsRef.current) detailsRef.current.open = false;
  };

  const submit = (chosen?: string) => {
    if (!selected) return;
    const text = chosen ?? value.trim();
    if (!existsOp && !text) return;
    onAdd({
      dimension: selected,
      operator,
      values: existsOp ? [] : [text],
    });
    close();
  };

  if (disabled) return null;

  return (
    <details
      ref={detailsRef}
      className="evumi-range"
      onToggle={(event) => {
        if (!event.currentTarget.open) {
          setSelected(null);
          setOperator("is");
          setValue("");
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          close();
          detailsRef.current?.querySelector("summary")?.focus();
        }
      }}
    >
      <summary aria-label={messages.addFilter}>
        <span aria-hidden="true">+</span> {messages.addFilter}
      </summary>
      <div className="evumi-range-menu evumi-filter-panel" role="group" aria-label={messages.addFilter}>
        {!selected ? (
          filterDimensionLabels.map((dim) => (
            <button
              key={dim.id}
              type="button"
              onClick={() => {
                setSelected(dim.id);
                setOperator("is");
                setValue("");
              }}
            >
              {messages[dim.label]}
            </button>
          ))
        ) : (
          <div className="ev:flex ev:flex-col ev:gap-2 ev:p-1.5">
            <div className="ev:flex ev:items-center ev:justify-between ev:gap-2">
              <button
                type="button"
                className="ev:w-auto ev:px-1 ev:py-0.5 ev:text-xs"
                onClick={() => setSelected(null)}
              >
                ← {messages.filterBack}
              </button>
              <span className="ev:truncate ev:text-xs ev:font-medium">
                {messages[filterDimensionLabels.find((d) => d.id === selected)!.label]}
              </span>
            </div>
            <select
              aria-label={messages.addFilter}
              className="evumi-filter-input"
              value={operator}
              onChange={(event) => setOperator(event.target.value as ReportFilter["operator"])}
            >
              {filterOperators.map((op) => (
                <option key={op.id} value={op.id}>
                  {messages[op.label]}
                </option>
              ))}
            </select>
            {!existsOp && (
              <>
                <input
                  type="text"
                  className="evumi-filter-input"
                  placeholder={messages.filterPlaceholder}
                  value={value}
                  onInput={(event) => setValue(event.currentTarget.value)}
                  onChange={(event) => setValue(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      submit();
                    }
                  }}
                />
                {suggestions.data?.rows.length ? (
                  <div className="ev:max-h-36 ev:overflow-y-auto">
                    {suggestions.data.rows
                      .filter((r) => !r.missing && r.name)
                      .slice(0, 15)
                      .map((row) => (
                        <button
                          key={row.name}
                          type="button"
                          onClick={() => submit(row.name)}
                        >
                          <span className="ev:truncate">{row.name}</span>
                          {row.visitors !== null ? <span>{row.visitors}</span> : null}
                        </button>
                      ))}
                  </div>
                ) : null}
              </>
            )}
            <div className="evumi-filter-actions">
              <button
                type="button"
                className="evumi-filter-apply"
                disabled={!existsOp && !value.trim()}
                onClick={() => submit()}
              >
                {messages.filterApply}
              </button>
            </div>
          </div>
        )}
      </div>
    </details>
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
