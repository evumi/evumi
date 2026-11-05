import { hasBreakdownSessionMetrics, type BreakdownOrder, type ReportDimension, type DimensionReport } from "@evumi/shared";
import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import type { CSSProperties } from "react";
import { Button } from "@evumi/ui/components/button";
import { formatNumber, formatExactNumber } from "@evumi/ui";
import { DataTable, type SortingState } from "@evumi/data-table";
import { ExternalLink } from "lucide-react";
import { BrandIcon } from "./brand-icon";
import { reportPageUrl } from "./page-url";

const labelsFor = (locale?: "en" | "zh-CN"): Record<string, string> => ({
  get source() { return m.sources_a488e9({}, { locale }); },
  get goal() { return m.goals_57060c({}, { locale }); },
  get channel() { return m.channels_c35ffb({}, { locale }); },
  get utm_campaign() { return m.campaigns_dc4fb5({}, { locale }); },
  get utm_source() { return m.utm_source_4ef45a({}, { locale }); },
  get utm_medium() { return m.utm_medium_2ed975({}, { locale }); },
  get utm_content() { return m.utm_content_fb9d3d({}, { locale }); },
  get utm_term() { return m.utm_term_3ad242({}, { locale }); },
  get page() { return m.pages_452c7b({}, { locale }); },
  get entry_page() { return m.entry_pages_b2fc1f({}, { locale }); },
  get exit_page() { return m.exit_pages_68962c({}, { locale }); },
  get browser() { return m.browsers_e19c3b({}, { locale }); },
  get os() { return m.operating_systems_360480({}, { locale }); },
  get device() { return m.devices_e15064({}, { locale }); },
  get country() { return m.countries_0cc659({}, { locale }); },
  get region() { return m.regions_0b5daa({}, { locale }); },
  get city() { return m.cities_ed84a1({}, { locale }); },
  get event() { return m.events_c56020({}, { locale }); },
});
export function dimensionLabel(value: string, locale?: "en" | "zh-CN") {
  return labelsFor(locale)[value] || value.replace(/^prop:/, "");
}
const namesFor = (locale?: "en" | "zh-CN"): Record<string, string> => ({
  get Direct() { return m.direct_762cd9({}, { locale }); },
  get Referral() { return m.referral_39637f({}, { locale }); },
  get "Organic Search"() { return m.organic_search_c35e3b({}, { locale }); },
  get "Paid Search"() { return m.paid_search_d58ff5({}, { locale }); },
  get "Organic Social"() { return m.organic_social_2d46f4({}, { locale }); },
  get "Paid Social"() { return m.paid_social_2504cf({}, { locale }); },
  get Email() { return m.email_3d708e({}, { locale }); },
  get Display() { return m.display_ads_a53623({}, { locale }); },
  get Desktop() { return m.desktop_f48d33({}, { locale }); },
  get Mobile() { return m.mobile_2e0733({}, { locale }); },
  get Tablet() { return m.tablet_2e48db({}, { locale }); },
});
function displayName(name: string, dimension: string, locale?: "en" | "zh-CN") {
  if (!name || name === "(direct)")
    return dimension === "source"
      ? m.direct_none_16a099({}, { locale })
      : dimension.startsWith("prop:")
        ? m.empty_string_2f3347({}, { locale })
        : m.unknown_4d8c1c({}, { locale });
  if (name === "(not set)") return m.not_set_2f5f1d({}, { locale });
  if (dimension === "country" && /^[A-Z]{2}$/.test(name))
    return (
      new Intl.DisplayNames([(locale ?? getLocale())], { type: "region" }).of(name) || name
    );
  return namesFor(locale)[name] || name;
}
export function ReportRows({
  filterable = true,
  data,
  dimension,
  domain,
  onFilter,
  order,
  onOrderChange,
  locale,
  assetUrl,
}: {
  assetUrl?: (file: string) => string | undefined;
  domain?: string;
  locale?: "en" | "zh-CN";
  filterable?: boolean;
  data: DimensionReport;
  dimension: ReportDimension;
  order?: BreakdownOrder;
  onOrderChange?: (order: BreakdownOrder) => void;
  onFilter: (
    dimension: ReportDimension,
    value: string,
    missing?: boolean,
  ) => void;
}) {
  const max = Math.max(1, ...data.rows.map((r) => r.visitors ?? 0));
  const sessionMetrics = !!order && hasBreakdownSessionMetrics(dimension);
  const sorting: SortingState = order ? [{ id: order.sort, desc: order.direction === "desc" }] : [];
  return (
    <DataTable
      ranking
      enableSorting={!!order}
      manualSorting
      sorting={sorting}
      onSortingChange={update => {
        const next = (typeof update === "function" ? update(sorting) : update)[0];
        if (next) onOrderChange?.({ sort: next.id as BreakdownOrder["sort"], direction: next.desc ? "desc" : "asc" });
      }}
      minWidth={sessionMetrics ? 600 : undefined}
      data={data.rows}
      label={dimensionLabel(dimension, locale)}
      columns={[
        {
          accessorKey: "name",
          sortDescFirst: false,
          header: dimensionLabel(dimension, locale),
          cell: ({ row }) => {
            const label = row.original.missing ? m.not_set_2f5f1d({}, { locale }) : displayName(row.original.name, dimension, locale);
            const href = ["page", "entry_page", "exit_page"].includes(dimension) && !row.original.missing
              ? reportPageUrl(domain, row.original.name) : undefined;
            return <div className="report-bar group flex w-full items-center" style={{ "--share": `${(100 * (row.original.visitors ?? 0)) / max}%` } as CSSProperties}>
              <Button variant="ghost" title={label} disabled={!filterable}
                className="report-filter h-full min-w-0 flex-1 justify-start gap-2 rounded-sm px-0 font-normal hover:underline"
                onClick={() => onFilter(dimension, row.original.name, row.original.missing)}>
                {dimension === "source" || dimension === "browser" || dimension === "os" || dimension === "device" ? (
                  <BrandIcon kind={dimension} name={row.original.name} assetUrl={assetUrl} />
                ) : dimension === "country" && /^[A-Z]{2}$/.test(row.original.name) ? (
                  <span aria-hidden="true" className="inline-flex w-[18px] shrink-0 items-center justify-center">{String.fromCodePoint(...[...row.original.name].map(c => 127397 + c.charCodeAt(0)))}</span>
                ) : null}
                <span className="truncate">{label}</span>
              </Button>
              {href && <a href={href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer"
                aria-label={m.open_value_in_a_new_4da423({p0: label}, { locale })} title={m.open_in_a_new_tab_79c5e0({}, { locale })}
                className="report-page-link ml-1 inline-flex h-full w-8 shrink-0 items-center justify-center rounded-sm text-muted-foreground opacity-0 hover:text-primary focus-visible:text-primary focus-visible:outline-2 focus-visible:outline-primary group-hover:opacity-100 group-focus-within:opacity-100">
                <ExternalLink className="size-3.5" aria-hidden="true" />
              </a>}
            </div>;
          },
        },
        {
          accessorKey: "visitors",
          sortDescFirst: true,
          header: m.visitors_8b358d({}, { locale }),
          size: dimension.includes("page") ? 130 : 96,
          cell: ({ getValue, row }) => (
            <span
              className="group inline-flex items-center justify-end gap-2"
              aria-label={formatExactNumber(row.original.visitors)}
              title={
                data.totalVisitors && row.original.visitors !== null
                  ? `${formatExactNumber(row.original.visitors)} · ${((row.original.visitors / data.totalVisitors) * 100).toFixed(1)}%`
                  : formatExactNumber(row.original.visitors)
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
        ...(sessionMetrics ? [
          {
            accessorKey: "bounceRate",
            header: m.bounce_rate_2ec91d({}, { locale }),
            size: 130,
            sortDescFirst: true,
            cell: ({ getValue }: { getValue: () => unknown }) => {
              const value = getValue() as number | null | undefined;
              return value == null ? "—" : `${new Intl.NumberFormat((locale ?? getLocale()), { maximumFractionDigits: 1 }).format(value)}%`;
            },
          },
          {
            accessorKey: "visitDuration",
            header: m.visit_duration_a7d86f({}, { locale }),
            size: 150,
            sortDescFirst: true,
            cell: ({ getValue }: { getValue: () => unknown }) => {
              const value = getValue() as number | null | undefined;
              if (value == null) return "—";
              const seconds = Math.max(0, Math.round(value));
              return seconds < 60 ? m.values_e9dc5d({ p0: seconds }, { locale }) : m.valuem_values_ce597b({ p0: Math.floor(seconds / 60), p1: seconds % 60 }, { locale });
            },
          },
        ] : []),
      ]}
    />
  );
}
