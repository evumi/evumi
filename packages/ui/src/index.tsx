import {tooltip} from '@tanstack/charts/tooltip';
import { useMemo, type ReactNode } from "react";
import { defineChart, areaY, lineY, dot } from "@tanstack/charts";
import { scaleLinear } from "@tanstack/charts/scales/linear";
import { scalePoint } from "@tanstack/charts/scales/point";
import { Chart } from "@tanstack/charts/react";
import { Button } from "./components/button";
import {
	Table,
	TableHeader,
	TableBody,
	TableRow,
	TableHead,
	TableCell,
} from "./components/table";
import { Download } from "lucide-react";
import { trendCsv, trendDate } from "./trend-csv";
export { Button };
export const formatNumber = (n: number | null | undefined) =>
  n == null ? "—" :
	new Intl.NumberFormat("zh-CN").format(n);
export function EmptyState({
	title,
	children,
	action,
}: {
	title: string;
	children: ReactNode;
	action?: ReactNode;
}) {
	return (
		<div className="mx-auto flex min-h-56 max-w-md flex-col items-center justify-center gap-3 px-6 py-12 text-center">
			<h3 className="text-base font-medium">{title}</h3>
			<p className="text-sm leading-6 text-muted-foreground">{children}</p>
			{action && <div className="mt-3">{action}</div>}
		</div>
	);
}
export function ErrorState({
	error,
	retry,
}: {
	error: unknown;
	retry?: () => void;
}) {
	return (
		<div
			role="alert"
			className="flex flex-col items-start gap-3 py-8 text-sm text-destructive"
		>
			<p>{error instanceof Error ? error.message : "加载失败，请重试。"}</p>
			{retry && (
				<Button variant="outline" onClick={retry}>
					重新加载
				</Button>
			)}
		</div>
	);
}
export type TrendMetric =
	| "visitors"
	| "visits"
	| "pageviews"
	| "viewsPerVisit"
	| "bounceRate"
	| "visitDuration";
export type TrendPoint = {
	date: string;
	visitors: number | null;
	pageviews: number | null;
	visits: number | null;
	viewsPerVisit: number | null;
	bounceRate: number | null;
	visitDuration: number | null;
	comparison?: number | null;
};
const metricLabels: Record<TrendMetric, string> = {
	visitors: "独立访客",
	visits: "访问次数",
	pageviews: "页面浏览量",
	viewsPerVisit: "每次访问页数",
	bounceRate: "跳出率",
	visitDuration: "访问时长",
};
export function TrendChart({
	data,
	metric = "visitors",
	timezone = "UTC",
	interval = "day",
	comparing = false,
  metricLabel,
}: {
	data: TrendPoint[];
	metric?: TrendMetric;
	timezone?: string;
	interval?: "minute" | "hour" | "day" | "month";
	comparing?: boolean;
  metricLabel?: string;
}) {
  const download = () => {
    const url = URL.createObjectURL(new Blob([trendCsv(data, metric, metricLabel || metricLabels[metric], timezone, comparing)], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `evumi-${metric}-${trendDate(data[0]?.date || "report", timezone).slice(0, 10)}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
	const definition = useMemo(
		() =>
			defineChart({
        tooltip:{use:tooltip,className:'evumi-chart-tooltip',format:point=>{const d=point.datum as TrendPoint;return `${/^\d+$/.test(d.date)?new Date(Number(d.date)).toLocaleString('zh-CN',{timeZone:timezone}):d.date} · ${metricLabel || metricLabels[metric]}: ${d[metric]===null?'—':d[metric]}${comparing?' · 对比: '+(d.comparison??'—'):''}`;}},
				marks: [
          ...(data.length === 1 ? [
            dot(data, { x: "date", y: (d: TrendPoint) => d[metric] ?? NaN, r: 4, fill: "var(--views-1)" }),
            ...(comparing ? [dot(data, { x: "date", y: (d: TrendPoint) => d.comparison ?? NaN, r: 4, fill: "var(--muted-foreground)" })] : []),
          ] : []),
					areaY(data, {
						x: "date",
						y: (d: TrendPoint) => d[metric] ?? NaN,
						fill: "var(--views-1)",
						fillOpacity: 0.08,
					}),
					lineY(data, {
						x: "date",
						y: (d: TrendPoint) => d[metric] ?? NaN,
						stroke: "var(--views-1)",
						strokeWidth: 2,
					}),
					...(comparing
						? [
								lineY(data, {
									x: "date",
									y: (d: TrendPoint) => d.comparison ?? NaN,
									stroke: "var(--muted-foreground)",
									strokeWidth: 1.5,
									strokeDasharray: "4 4",
								}),
							]
						: []),
				],
				scales: {
					x: {
						scale: () => scalePoint<string>().padding(0),
						axis: {
							line: false,
							ticks: {
								values: data
									.filter(
										(_, i) =>
											i % Math.ceil(Math.max(1, data.length - 1) / 4) === 0 ||
											i === data.length - 1,
									)
									.map((d) => d.date),
								size: 0,
								format: (value: string) =>
									/^\d+$/.test(value)
										? new Date(Number(value)).toLocaleTimeString("zh-CN", {
												timeZone: timezone,
												hour: "2-digit",
												minute: "2-digit",
											})
										: interval === "month"
											? value.slice(0, 7)
											: value.slice(5).replace("-", "/"),
							},
						},
					},
					y: {
						scale: scaleLinear().domain([
							0,
							Math.max(
								metric === "bounceRate" ? 100 : 2,
								...data.map((d) => Math.max(d[metric] ?? 0, d.comparison ?? 0) * (data.length === 1 ? 1.05 : 1)),
							),
						]),
						grid: { stroke: "var(--border)", strokeWidth: 1, strokeOpacity: 1 },
						axis: {
							line: false,
							ticks: {
								count: 4,
								size: 0,
								format: (value: number) =>
									metric === "bounceRate"
										? `${value}%`
										: metric === "visitDuration"
											? `${Math.floor(value / 60)}:${String(Math.floor(value % 60)).padStart(2, "0")}`
											: metric === "viewsPerVisit"
												? String(value)
												: Number.isInteger(value)
													? formatNumber(value)
													: "",
							},
						},
					},
				},
			}),
		[data, metric, metricLabel, timezone, interval, comparing],
	);
	return (
		<div className="chart-frame min-w-0 px-2 pb-2 sm:px-5">
      <div className="mb-1 flex justify-end">
        <Button variant="ghost" size="icon-32" className="size-11 text-muted-foreground sm:size-8"
          aria-label="下载趋势数据 CSV" title="下载趋势数据 CSV" disabled={!data.length} onClick={download}>
          <Download className="size-4" />
        </Button>
      </div>
			<Chart
				definition={definition}
				initialWidth={1000}
				height={280}
				ariaLabel={`${metricLabel || metricLabels[metric]}趋势`}
			/>
      <div className="sr-only">
        <Table>
          <caption>{metricLabel || metricLabels[metric]}趋势，时区 {timezone}</caption>
          <TableHeader><TableRow><TableHead>日期</TableHead><TableHead>{metricLabel || metricLabels[metric]}</TableHead>{comparing && <TableHead>对比周期</TableHead>}</TableRow></TableHeader>
          <TableBody>{data.map(point => <TableRow key={point.date}>
            <TableCell>{trendDate(point.date, timezone)}</TableCell><TableCell>{point[metric] ?? "—"}</TableCell>
            {comparing && <TableCell>{point.comparison ?? "—"}</TableCell>}
          </TableRow>)}</TableBody>
        </Table>
      </div>
		</div>
	);
}
export function Sparkline({
	data,
}: {
	data: { hour: string; visitors: number }[];
}) {
	const definition = useMemo(
		() =>
			defineChart({
				marks: [
					areaY(data, {
						x: "hour",
						y: "visitors",
						fill: "var(--views-1)",
						fillOpacity: 0.08,
					}),
					lineY(data, {
						x: "hour",
						y: "visitors",
						stroke: "var(--views-1)",
						strokeWidth: 1.7,
					}),
				],
				scales: {
					x: { scale: () => scalePoint<string>().padding(0), axis: false },
					y: {
						scale: scaleLinear().domain([
							0,
							Math.max(2, ...data.map((d) => d.visitors)),
						]),
						axis: false,
					},
				},
			}),
		[data],
	);
	return (
		<Chart
			definition={definition}
			initialWidth={300}
			height={72}
			ariaLabel="过去 24 小时访客趋势"
		/>
	);
}
