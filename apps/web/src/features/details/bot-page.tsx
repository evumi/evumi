import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import { useState, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Bot, ChevronLeft, ChevronRight, Search } from "lucide-react";
import type { BotCategory, BotReport, Site } from "@evumi/shared";
import { DataTable } from "@evumi/data-table";
import { Button } from "@evumi/ui/components/button";
import { Input } from "@evumi/ui/components/input";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { ErrorState, formatNumber } from "@evumi/ui";
import { api } from "../../lib/api";
import { safeReportRange, type DateSelection } from "../../lib/report-range";
import { useDebouncedValue, useScopedState } from "../../lib/use-debounced-value";
import { CrawlerSection } from "./crawler-section";

type CategoryFilter = "all" | BotCategory;

const categories: Record<BotCategory, () => string> = {
  ai_crawler: () => m.bot_category_ai_crawler(),
  crawler: () => m.bot_category_search_crawler(),
  preview: () => m.link_preview_42e80d(),
  automation: () => m.automation_cafa42(),
  blocked_network: () => m.known_bot_network_3e7cc5(),
};
const categoryFilters: readonly { value: CategoryFilter; label: () => string }[] = [
  { value: "all", label: () => m.bot_category_all() },
  { value: "ai_crawler", label: () => m.bot_category_ai_crawlers() },
  { value: "crawler", label: () => m.bot_category_crawlers() },
  { value: "preview", label: () => m.bot_category_previews() },
  { value: "automation", label: () => m.bot_category_automation() },
  { value: "blocked_network", label: () => m.bot_category_blocked_network() },
];
const detectors: Record<string, () => string> = {
  "": () => m.bot_detector_unrecorded(),
  both: () => m.bot_detector_both(),
  plausible: () => m.bot_detector_plausible(),
  isbot: () => m.bot_detector_isbot(),
  blocklist: () => m.bot_detector_blocklist(),
};
export function BotPage({
  site,
  selection,
  now,
}: {
  site: Site;
  selection: DateSelection;
  now?: number;
}) {
  const scopeKey = useMemo(
    () => JSON.stringify([selection.period ?? null, selection.from ?? null, selection.to ?? null]),
    [selection.period, selection.from, selection.to],
  );
  const [search, setSearch] = useState(""),
    [category, setCategory] = useState<CategoryFilter>("all"),
    [page, setPage] = useScopedState(scopeKey, 0);
  const deferred = useDebouncedValue(search, 200),
    limit = 25,
    range = useMemo(
      () => safeReportRange(selection, now ?? Date.now(), site.timezone),
      [selection.period, selection.from, selection.to, now, site.timezone],
    );
  const context = `${site.id}:${scopeKey}`;
  const query = useQuery({
    queryKey: ["bots", site.id, range.start, range.end, deferred, category, page, limit],
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      api<BotReport>(`/api/sites/${site.id}/reports/bots`, {
        ...range,
        search: deferred,
        ...(category !== "all" ? { category } : {}),
        offset: page * limit,
        limit,
      }, undefined, signal),
    meta: { reportContext: context },
    // Paging and searching keep the current rows; another range or site never shows the old ones.
    placeholderData: (previous, previousQuery) => previousQuery?.meta?.reportContext === context ? previous : undefined,
  });
  return (
    <section className="min-w-0 space-y-4">
      <div>
        <h1 className="flex items-center gap-2 text-xl font-semibold">
          <Bot className="size-5" />
          {m.bot_traffic_a5e738()} </h1>
        <p className="mt-1 text-sm leading-6 text-muted-foreground">
          {m.bot_traffic_detection_note()} </p>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="relative w-full sm:w-72">
          <Search className="absolute left-3 top-3 size-4 text-muted-foreground" />
          <Input
            aria-label={m.search_bots_or_paths_c17e60()}
            className="pl-9"
            placeholder={m.search_bots_paths_or_events_b69165()}
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(0);
            }}
          />
        </div>
        {query.data && (
          <p className="text-sm text-muted-foreground">
            {m.recorded_5ebeeb()}{" "}
            <span className="font-medium tabular-nums text-foreground">
              {formatNumber(query.data.events)}
            </span>{" "}
            {m.requests_60c38e()}
            {query.data.counted > 0 && <> · {m.bots_counted_as_human({ p0: formatNumber(query.data.counted) })}</>}
          </p>
        )}
      </div>
      <div
        role="group"
        aria-label={m.bot_category_filter_label()}
        className="flex flex-wrap items-center gap-1.5"
      >
        {categoryFilters.map((option) => {
          const active = category === option.value;
          return (
            <Button
              key={option.value}
              type="button"
              size="32"
              variant={active ? "secondary" : "ghost"}
              aria-pressed={active}
              className={active ? "text-foreground" : "text-muted-foreground"}
              onClick={() => {
                setCategory(option.value);
                setPage(0);
              }}
            >
              {option.label()}
            </Button>
          );
        })}
      </div>
      {query.error ? (
        <ErrorState error={query.error} retry={() => void query.refetch()} />
      ) : query.isPending ? (
        <Skeleton className="h-72" />
      ) : (
        <div
          className="overflow-hidden rounded-md bg-card"
          aria-busy={query.isFetching}
        >
          <DataTable
            label={m.bot_traffic_a5e738()}
            data={query.data.rows}
            enableSorting={false}
            minWidth={660}
            empty={
              search || category !== "all"
                ? m.no_matching_bot_records_424bda()
                : m.no_bot_records_for_this_0f0143()
            }
            columns={[
              {
                accessorKey: "bot",
                header: m.bot_a4d144(),
                meta: { width: 220 },
                cell: ({ row }) => (
                  <div>
                    <span className="font-medium">{row.original.bot}</span>
                    <p className="text-xs text-muted-foreground">
                      <span
                        className={
                          row.original.category === "ai_crawler"
                            ? "font-medium text-primary"
                            : undefined
                        }
                      >
                        {categories[row.original.category]?.() ?? row.original.category}
                      </span>
                      {detectors[row.original.detector] && <> · {detectors[row.original.detector]!()}</>}
                    </p>
                  </div>
                ),
              },
              {
                accessorKey: "pathname",
                header: m.path_event_02c34a(),
                size: 400,
                meta: { align: "left" },
                cell: ({ row }) => (
                  <div className="text-left">
                    <span
                      className="block truncate"
                      title={row.original.hostname + row.original.pathname}
                    >
                      {row.original.pathname}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {row.original.name}
                    </span>
                  </div>
                ),
              },
              {
                accessorKey: "events",
                header: m.count_05c518(),
                size: 80,
                cell: ({ getValue }) => formatNumber(Number(getValue())),
              },
              {
                accessorKey: "lastSeen",
                header: m.last_seen_de314b(),
                size: 150,
                cell: ({ getValue }) =>
                  new Date(Number(getValue())).toLocaleString(getLocale(), {
                    timeZone: site.timezone,
                    month: "2-digit",
                    day: "2-digit",
                    hour: "2-digit",
                    minute: "2-digit",
                  }),
              },
            ]}
          />
          <div className="flex items-center justify-between border-t border-border px-4 py-3 text-xs text-muted-foreground">
            <span>
              {m.total_76e547()} {formatNumber(query.data.total)} {m.items_page_6c7d68()} {page + 1} {m.label_d24d3c()} </span>
            <div className="flex gap-2">
              <Button
                variant="ghost"
                size="icon-32"
                aria-label={m.previous_c9b9ae()}
                disabled={!page || query.isFetching}
                onClick={() => setPage((p) => p - 1)}
              >
                <ChevronLeft />
              </Button>
              <Button
                variant="ghost"
                size="icon-32"
                aria-label={m.next_8a8542()}
                disabled={!query.data.hasMore || query.isFetching}
                onClick={() => setPage((p) => p + 1)}
              >
                <ChevronRight />
              </Button>
            </div>
          </div>
        </div>
      )}
      <p className="text-xs leading-5 text-muted-foreground">
        {m.normal_traffic_is_prioritized_bot_64a38f()} </p>
      <CrawlerSection site={site} range={range} />
    </section>
  );
}
