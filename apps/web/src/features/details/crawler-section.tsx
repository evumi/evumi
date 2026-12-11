import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { CrawlPurpose, CrawlReport, OverviewMetrics, Site } from "@evumi/shared";
import { DataTable } from "@evumi/data-table";
import { ErrorState, formatNumber } from "@evumi/ui";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { api } from "../../lib/api";
import { stackedSeries, statusMix, type StatusClass } from "../../lib/crawlers";
import type { TimeRange } from "../../lib/report-range";

const purposes: Record<CrawlPurpose, () => string> = {
  training: () => m.crawler_purpose_training(),
  search: () => m.crawler_purpose_search(),
  assistant: () => m.crawler_purpose_assistant(),
  other: () => m.crawler_purpose_other(),
};
const statusLabels: Record<StatusClass, () => string> = {
  "2xx": () => m.crawler_status_2xx(),
  "3xx": () => m.crawler_status_3xx(),
  "4xx": () => m.crawler_status_4xx(),
  "5xx": () => m.crawler_status_5xx(),
  other: () => m.crawler_status_other(),
};
// Five chart-series theme tokens plus the muted "other operators" token.
const stackColors = ["var(--views-1)", "var(--views-2)", "var(--views-3)", "var(--views-4)", "var(--views-5)", "var(--views-other)"];
const statusColors: Record<StatusClass, string> = { "2xx": "var(--success)", "3xx": "var(--primary)", "4xx": "var(--warning)", "5xx": "var(--destructive)", other: "var(--muted-foreground)" };

const percent = (part: number, whole: number) => (whole ? Math.round((part / whole) * 100) : 0);

/**
 * AI crawler requests read from the site's server-side request log. They never reach the tracker,
 * so they are not visits: the section sits beside Bot traffic and the human AI Assistants channel,
 * and no crawler number feeds a human metric.
 */
export function CrawlerSection({ site, range }: { site: Site; range: Pick<TimeRange, "start" | "end"> }) {
  const crawls = useQuery({
    queryKey: ["bot-crawls", site.id, range.start, range.end],
    queryFn: ({ signal }: { signal: AbortSignal }) => api<CrawlReport>(`/api/sites/${site.id}/reports/bots/crawls`, { start: range.start, end: range.end }, undefined, signal),
  });
  // Human visits from AI assistants in the same range; the one metric the crawler numbers sit beside.
  const assistants = useQuery({
    queryKey: ["bot-crawls-assistants", site.id, range.start, range.end],
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      api<OverviewMetrics>(`/api/sites/${site.id}/reports/metrics`, { start: range.start, end: range.end, filters: [{ dimension: "channel", operator: "is", values: ["AI Assistants"] }] }, undefined, signal),
    // Public pages may hide the channel; the section then shows crawler numbers alone.
    retry: false,
  });
  const data = crawls.data;
  const stacked = useMemo(() => (data ? stackedSeries(data) : undefined), [data]);
  const mix = useMemo(() => (data ? statusMix(data.statuses) : []), [data]);
  const locale = getLocale();
  const label = (bucket: string) =>
    data?.interval === "hour"
      ? new Date(Number(bucket)).toLocaleString(locale, { timeZone: site.timezone, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
      : new Date(`${bucket}T00:00:00Z`).toLocaleDateString(locale, { timeZone: "UTC", month: "short", day: "numeric" });
  const colorFor = (index: number, operator: string | null) => stackColors[operator === null ? stackColors.length - 1 : index]!;
  const peak = Math.max(1, ...(stacked?.bars.map((bar) => bar.total) ?? []));

  return (
    <section className="min-w-0 space-y-4" aria-labelledby="crawler-heading">
      <div>
        <h2 id="crawler-heading" className="text-base font-semibold">{m.crawler_title()}</h2>
        <p className="mt-1 text-sm leading-6 text-muted-foreground">{m.crawler_description()}</p>
      </div>
      {crawls.error ? (
        <ErrorState error={crawls.error} retry={() => void crawls.refetch()} />
      ) : !data ? (
        <Skeleton className="h-48" />
      ) : data.requests === 0 ? (
        <div className="rounded-md bg-card px-5 py-6 text-sm leading-6">
          <p className="font-medium">{m.crawler_empty()}</p>
          <p className="mt-1 text-muted-foreground">
            {m.crawler_empty_help()}{" "}
            <Link to="/docs/$" params={{ _splat: "guides/ai-crawlers" }} className="font-medium text-primary underline-offset-4 hover:underline">
              {m.crawler_setup_guide()}
            </Link>
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          <dl className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="rounded-md bg-card px-5 py-4">
              <dt className="text-xs text-muted-foreground">{m.crawler_requests()}</dt>
              <dd className="mt-1 text-2xl font-semibold tabular-nums">{formatNumber(data.requests)}</dd>
            </div>
            <div className="rounded-md bg-card px-5 py-4">
              <dt className="text-xs text-muted-foreground">{m.crawler_verified_share()}</dt>
              <dd className="mt-1 text-2xl font-semibold tabular-nums">{percent(data.verified, data.requests)}%</dd>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">{m.crawler_verified_help({ verified: formatNumber(data.verified) })}</p>
            </div>
            <div className="rounded-md bg-card px-5 py-4">
              <dt className="text-xs text-muted-foreground">{m.crawler_human_visitors()}</dt>
              <dd className="mt-1 text-2xl font-semibold tabular-nums">{assistants.data ? formatNumber(assistants.data.visitors ?? 0) : "–"}</dd>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">{m.crawler_human_help()}</p>
            </div>
          </dl>
          {stacked && stacked.bars.length > 0 && (
            <div className="rounded-md bg-card px-5 py-4">
              <h3 className="text-sm font-medium">{m.crawler_over_time()}</h3>
              <div role="img" aria-label={m.crawler_chart_label()} className="mt-3 flex h-40 items-end gap-px">
                {stacked.bars.map((bar) => (
                  <div key={bar.bucket} className="flex h-full min-w-0 flex-1 flex-col justify-end" title={`${label(bar.bucket)}: ${formatNumber(bar.total)}`}>
                    {[...bar.parts].reverse().map((part) => {
                      const index = part.operator === null ? -1 : stacked.operators.indexOf(part.operator);
                      return part.requests ? <div key={part.operator ?? "other"} style={{ height: `${(part.requests / peak) * 100}%`, background: colorFor(index, part.operator) }} /> : null;
                    })}
                  </div>
                ))}
              </div>
              <div className="mt-1 flex justify-between text-xs text-muted-foreground">
                <span>{label(stacked.bars[0]!.bucket)}</span>
                <span>{label(stacked.bars.at(-1)!.bucket)}</span>
              </div>
              <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs">
                {[...stacked.operators, ...(stacked.hasOther ? [null] : [])].map((operator, index) => (
                  <li key={operator ?? "other"} className="flex items-center gap-1.5">
                    <span className="size-2.5 rounded-sm" style={{ background: colorFor(index, operator) }} />
                    {operator ?? m.crawler_other_operators()}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="rounded-md bg-card px-5 py-4">
            <h3 className="text-sm font-medium">{m.crawler_status_heading()}</h3>
            <div className="mt-3 flex h-2 overflow-hidden rounded-sm" role="img" aria-label={mix.map((s) => `${statusLabels[s.statusClass]()} ${percent(s.requests, data.requests)}%`).join(", ")}>
              {mix.map((s) => <div key={s.statusClass} style={{ width: `${(s.requests / data.requests) * 100}%`, background: statusColors[s.statusClass] }} />)}
            </div>
            <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs">
              {mix.map((s) => (
                <li key={s.statusClass} className="flex items-center gap-1.5">
                  <span className="size-2.5 rounded-sm" style={{ background: statusColors[s.statusClass] }} />
                  {statusLabels[s.statusClass]()} <span className="tabular-nums text-muted-foreground">{formatNumber(s.requests)} · {percent(s.requests, data.requests)}%</span>
                </li>
              ))}
            </ul>
          </div>
          <div className="overflow-hidden rounded-md bg-card">
            <DataTable
              label={m.crawler_bots_heading()}
              data={data.bots}
              enableSorting={false}
              minWidth={560}
              empty={m.crawler_empty()}
              columns={[
                { accessorKey: "bot", header: m.crawler_col_bot(), meta: { width: 200 }, cell: ({ row }) => <div><span className="font-medium">{row.original.bot}</span><p className="text-xs text-muted-foreground">{row.original.operator}</p></div> },
                { accessorKey: "purpose", header: m.crawler_col_purpose(), size: 120, cell: ({ row }) => purposes[row.original.purpose]?.() ?? row.original.purpose },
                { accessorKey: "requests", header: m.crawler_col_requests(), size: 100, cell: ({ getValue }) => formatNumber(Number(getValue())) },
                { accessorKey: "verified", header: m.crawler_col_verified(), size: 110, cell: ({ row }) => `${percent(row.original.verified, row.original.requests)}%` },
              ]}
            />
          </div>
          <div className="overflow-hidden rounded-md bg-card">
            <DataTable
              label={m.crawler_pages_heading()}
              data={data.pages}
              enableSorting={false}
              minWidth={560}
              empty={m.crawler_empty()}
              columns={[
                { accessorKey: "pathname", header: m.crawler_col_page(), size: 360, meta: { align: "left" }, cell: ({ row }) => <span className="block truncate text-left" title={row.original.hostname + row.original.pathname}>{row.original.pathname}</span> },
                { accessorKey: "bots", header: m.crawler_col_crawlers(), size: 90, cell: ({ getValue }) => formatNumber(Number(getValue())) },
                { accessorKey: "requests", header: m.crawler_col_requests(), size: 100, cell: ({ getValue }) => formatNumber(Number(getValue())) },
                { accessorKey: "lastSeen", header: m.crawler_col_last_crawled(), size: 150, cell: ({ getValue }) => new Date(Number(getValue())).toLocaleString(locale, { timeZone: site.timezone, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) },
              ]}
            />
          </div>
          <p className="text-xs leading-5 text-muted-foreground">{m.crawler_retention_note()}</p>
        </div>
      )}
    </section>
  );
}
