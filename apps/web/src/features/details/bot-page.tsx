import { useDeferredValue, useState, useMemo } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Bot, ChevronLeft, ChevronRight, Search } from "lucide-react";
import type { BotReport, Site } from "@evumi/shared";
import { DataTable } from "@evumi/data-table";
import { Button } from "@evumi/ui/components/button";
import { Input } from "@evumi/ui/components/input";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { ErrorState, formatNumber } from "@evumi/ui";
import { api } from "../../lib/api";
import { reportRange, type DateSelection } from "../../lib/report-range";

const categories = {
  crawler: "搜索 / AI 爬虫",
  preview: "链接预览",
  automation: "自动化工具",
  blocked_network: "已知机器人网络",
};
export function BotPage({
  site,
  selection,
}: {
  site: Site;
  selection: DateSelection;
}) {
  const [search, setSearch] = useState(""),
    [page, setPage] = useState(0);
  const deferred = useDeferredValue(search),
    range = useMemo(
      () => reportRange(selection, Date.now(), site.timezone),
      [selection.period, selection.from, selection.to, site.timezone],
    );
  const query = useQuery({
    queryKey: ["bots", site.id, range.start, range.end, deferred, page],
    queryFn: () =>
      api<BotReport>(`/api/sites/${site.id}/report`, {
        ...range,
        report: "bots",
        search: deferred,
        offset: page * 25,
      }),
    placeholderData: keepPreviousData,
  });
  return (
    <section className="min-w-0 space-y-4">
      <div>
        <h1 className="flex items-center gap-2 text-xl font-semibold">
          <Bot className="size-5" />
          机器人流量
        </h1>
        <p className="mt-1 text-sm leading-6 text-muted-foreground">
          最近 30
          天识别到的爬虫、链接预览与自动化访问，单独记录，不计入访客和转化。
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="relative w-full sm:w-72">
          <Search className="absolute left-3 top-3 size-4 text-muted-foreground" />
          <Input
            aria-label="搜索机器人或路径"
            className="pl-9"
            placeholder="搜索机器人、路径或事件…"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(0);
            }}
          />
        </div>
        {query.data && (
          <p className="text-sm text-muted-foreground">
            已记录{" "}
            <span className="font-medium tabular-nums text-foreground">
              {formatNumber(query.data.events)}
            </span>{" "}
            次访问
          </p>
        )}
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
            label="机器人流量"
            data={query.data.rows}
            enableSorting={false}
            minWidth={660}
            empty={
              search ? "没有匹配的机器人记录" : "当前时间范围内没有机器人记录"
            }
            columns={[
              {
                accessorKey: "bot",
                header: "机器人",
                meta: { width: 220 },
                cell: ({ row }) => (
                  <div>
                    <span className="font-medium">{row.original.bot}</span>
                    <p className="text-xs text-muted-foreground">
                      {categories[row.original.category]}
                    </p>
                  </div>
                ),
              },
              {
                accessorKey: "pathname",
                header: "访问路径 / 事件",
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
                header: "次数",
                size: 80,
                cell: ({ getValue }) => formatNumber(Number(getValue())),
              },
              {
                accessorKey: "lastSeen",
                header: "最近访问",
                size: 150,
                cell: ({ getValue }) =>
                  new Date(Number(getValue())).toLocaleString("zh-CN", {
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
              共 {formatNumber(query.data.total)} 项 · 第 {page + 1} 页
            </span>
            <div className="flex gap-2">
              <Button
                variant="ghost"
                size="icon-32"
                aria-label="上一页"
                disabled={!page || query.isFetching}
                onClick={() => setPage((p) => p - 1)}
              >
                <ChevronLeft />
              </Button>
              <Button
                variant="ghost"
                size="icon-32"
                aria-label="下一页"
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
        正常流量优先处理，机器人记录可能延迟；缓冲容量不足时可能省略部分记录。手动屏蔽的流量和垃圾来源不记录。
      </p>
    </section>
  );
}
