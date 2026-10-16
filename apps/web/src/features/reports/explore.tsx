import { reportQueryOptions } from "../../lib/report-query";
import { useState, type CSSProperties } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { Button } from "@evumi/ui/components/button";
import { Input } from "@evumi/ui/components/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@evumi/ui/components/select";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { ErrorState, formatNumber } from "@evumi/ui";
import { ArrowRight, Flag, MousePointer2, Plus, Search, X } from "lucide-react";
import type { ExplorePoint, ExploreResult } from "@evumi/shared";
import type { Scope } from "./report-panel";
import { FunnelEditor } from "./funnels";
import { api } from "../../lib/api";
export function Explore({ scope }: { scope: Scope }) {
	const [direction, setDirection] = useState<"forward" | "backward">("forward"),
		[path, setPath] = useState<ExplorePoint[]>([]),
		[search, setSearch] = useState(""),
		[editor, setEditor] = useState(false),
		client = useQueryClient();
	const count = Math.min(8, Math.max(3, path.length + 1));
	const queries = useQueries({
		queries: Array.from({ length: count }, (_, i) => ({
			...reportQueryOptions<ExploreResult>(client, scope, "explore", [direction, path.slice(0, i)]),
			enabled: i <= path.length,
			queryFn: () =>
				api<ExploreResult>(`/api/sites/${scope.site.id}/report`, {
					report: "explore",
					...scope,
					site: undefined,
                refreshWindow: undefined,
					journey: { direction, path: path.slice(0, i) },
				}),
		})),
	});
	return (
		<>
			<div className="mb-5 flex flex-wrap items-center justify-between gap-3">
				<h3 className="text-sm font-medium">探索用户路径</h3>
				<div className="flex items-center gap-2">
					<Select
						value={direction}
						onValueChange={(v) => {
							setDirection(v as typeof direction);
							setPath([]);
						}}
					>
						<SelectTrigger aria-label="路径方向" className="w-36">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="forward">从起点向后</SelectItem>
							<SelectItem value="backward">从终点向前</SelectItem>
						</SelectContent>
					</Select>
					{path.length >= 2 && scope.site.canEdit !== false && (
						<Button variant="ghost" size="sm" onClick={() => setEditor(true)}>
							<Plus className="size-3" />
							保存为漏斗
						</Button>
					)}
					{path.length > 0 && (
						<Button
							variant="ghost"
							size="icon"
							aria-label="重置路径"
							onClick={() => setPath([])}
						>
							<X className="size-4" />
						</Button>
					)}
				</div>
			</div>
			{!!queries[0]?.data?.coverage?.excludedAmbiguousSessions && <p className="mb-4 text-xs leading-5 text-muted-foreground">已分析 {formatNumber(queries[0].data.coverage.analyzedSessions)} / {formatNumber(queries[0].data.coverage.totalSessions)} 个候选会话；{formatNumber(queries[0].data.coverage.excludedAmbiguousSessions)} 个历史会话包含同秒事件，因顺序不明已排除。</p>}
			<div className="overflow-x-auto pb-3">
				<div className="flex min-h-80 gap-5">
					{queries.map((query, i) => (
						<div key={i} className="min-w-60 flex-1 basis-0">
							<p className="mb-4 text-xs font-medium text-muted-foreground">
								{i === 0
									? direction === "forward"
										? "起点"
										: "终点"
									: `${i} 步${direction === "forward" ? "之后" : "之前"}`}
							</p>
							{i === 0 && (
								<div className="relative mb-3">
									<Search className="absolute left-2.5 top-3 size-3.5 text-muted-foreground" />
									<Input
										value={search}
										onChange={(e) => setSearch(e.target.value)}
										placeholder="搜索页面或事件"
										aria-label="搜索路径起点"
										className="pl-8"
									/>
								</div>
							)}
							{i > path.length ? (
								<p className="py-16 text-center text-sm text-muted-foreground">
									选择{i === 1 ? "起点" : "上一步"}继续
								</p>
							) : query.error ? (
								<ErrorState error={query.error} />
							) : query.isPending ? (
								<Skeleton className="h-60" />
							) : (
								<>
									<div className="grid gap-1">
										{query.data.rows
											.filter(
												(r) =>
													i !== 0 ||
													r.value.toLowerCase().includes(search.toLowerCase()),
											)
											.map((row) => (
												<Button
													key={JSON.stringify([row.kind, row.value])}
													variant="ghost"
													title={row.value}
													aria-pressed={
														path[i]?.kind === row.kind &&
														path[i]?.value === row.value
													}
													className={`report-bar h-9 justify-start px-2 font-normal ${path[i]?.kind === row.kind && path[i]?.value === row.value ? "text-primary ring-1 ring-primary/40" : ""}`}
													style={
														{
															"--share": `${(100 * row.count) / Math.max(1, ...query.data.rows.map((r) => r.count))}%`,
														} as CSSProperties
													}
													onClick={() =>
														setPath([
															...path.slice(0, i),
															{ kind: row.kind, value: row.value },
														])
													}
												>
													{row.kind === "page" ? (
														<Flag className="size-3 text-muted-foreground" />
													) : (
														<MousePointer2 className="size-3 text-muted-foreground" />
													)}
													<span className="min-w-0 flex-1 truncate text-left">
														{row.value}
													</span>
													<span className="text-xs tabular-nums">
														{formatNumber(row.count)}
													</span>
													<ArrowRight className="size-3 text-muted-foreground" />
												</Button>
											))}
									</div>
									{!query.data.rows.length && (
										<p className="py-16 text-center text-sm text-muted-foreground">
											没有后续路径
										</p>
									)}
									{query.data.ended > 0 && (
										<p className="mt-4 text-xs text-muted-foreground">
											{formatNumber(query.data.ended)} 个会话在此
											{direction === "forward" ? "结束" : "开始"}
										</p>
									)}
									{query.data.hasMore && (
										<p className="mt-3 text-xs text-muted-foreground">
											展示前 50 条路径，可缩小日期或筛选范围。
										</p>
									)}
								</>
							)}
						</div>
					))}
				</div>
			</div>
			<p className="mt-3 text-xs text-muted-foreground">
				按会话去重 · 查看相邻页面和事件 · 重复路径在同一会话中计一次
			</p>
			{editor && (
				<FunnelEditor
					scope={scope}
					steps={(direction === "backward" ? [...path].reverse() : path).map(
						(p) => ({
							...p,
							name: p.kind === "page" ? `访问 ${p.value}` : p.value,
							match: "exact",
						}),
					)}
					onClose={() => setEditor(false)}
					onSaved={() => {
						setEditor(false);
						void client.invalidateQueries({
							queryKey: ["funnels", scope.site.id],
						});
					}}
				/>
			)}
		</>
	);
}
