import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import {tooltip} from '@tanstack/charts/tooltip';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { defineChart, areaY, lineY, dot, ruleX, ruleY, type ChartRenderContext } from "@tanstack/charts";
import { decorative } from "@tanstack/charts/mark/decorative";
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
import { currentTrendHour, trendLineSegments, trendTickCount, trendYScale } from "./trend-series";
import { groupTrendMarkers, markerBand, type TrendMarker, type TrendMarkerGroup } from "./trend-markers";
export { Button };
export { formatNumber, formatExactNumber } from "./lib/number-format";
import { formatNumber } from "./lib/number-format";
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
			<p>{error instanceof Error ? error.message : m.could_not_load_please_try_dc9144()}</p>
			{retry && (
				<Button variant="outline" onClick={retry}>
					{m.reload_7bdd5c()}</Button>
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
export { groupTrendMarkers, type TrendMarker, type TrendMarkerGroup } from "./trend-markers";
type MarkerLayout = { top: number; xs: Record<string, number> };

/** Touch screens get larger marker targets, so markers group sooner. */
function useCoarsePointer() {
	const [coarse, setCoarse] = useState(false);
	useEffect(() => {
		if (typeof window.matchMedia !== "function") return;
		const query = window.matchMedia("(pointer: coarse)");
		const update = () => setCoarse(query.matches);
		update();
		query.addEventListener("change", update);
		return () => query.removeEventListener("change", update);
	}, []);
	return coarse;
}

const metricLabels: Record<TrendMetric, string> = {
	get visitors() { return m.unique_visitors_716b57(); },
	get visits() { return m.total_visits_0339c6(); },
	get pageviews() { return m.total_pageviews_def2fd(); },
	get viewsPerVisit() { return m.views_per_visit_aa3b65(); },
	get bounceRate() { return m.bounce_rate_2ec91d(); },
	get visitDuration() { return m.visit_duration_a7d86f(); },
};
export function TrendChart({
	data,
	metric = "visitors",
	timezone = "UTC",
	interval = "day",
	comparing = false,
  metricLabel,
  locale,
  markers,
  renderMarkers,
  actions,
  onSelectDate,
  formatValue,
  yFloor,
  showIsolated = false,
  thresholds,
}: {
	data: TrendPoint[];
	metric?: TrendMetric;
	timezone?: string;
	interval?: "minute" | "hour" | "day" | "month";
	comparing?: boolean;
  metricLabel?: string;
  locale?: "en" | "zh-CN";
  /** Points in time to mark with a dashed rule; `renderMarkers` draws their targets above the plot. */
  markers?: readonly TrendMarker[];
  renderMarkers?: (groups: TrendMarkerGroup[]) => ReactNode;
  /** Extra buttons next to the download button. */
  actions?: ReactNode;
  /** A point picked by click, tap, Enter or Space. */
  onSelectDate?: (date: string) => void;
  /** Values with their own unit (for example milliseconds): axis ticks, tooltip and the data table. */
  formatValue?: (value: number) => string;
  /** Lowest upper bound of the value axis, for series far smaller than the default of 2. */
  yFloor?: number;
  /** Mark a value whose neighbours are both missing; a line alone cannot show a single point. */
  showIsolated?: boolean;
  /** Optional horizontal reference lines (for example Web Vitals good/poor thresholds). */
  thresholds?: readonly { value: number; color: string }[];
}) {
  const known = useMemo(() => new Set(data.map((d) => d.date)), [data]);
  const shown = useMemo(() => (markers ?? []).filter((m) => known.has(m.date)), [markers, known]);
  const markerDates = useMemo(() => [...new Set(shown.map((m) => m.date))], [shown]);
  const [layout, setLayout] = useState<MarkerLayout | null>(null);
  const coarse = useCoarsePointer();
  // Positions come from the chart's own scale after each layout (including resizes); the state
  // only changes when a position does, so this cannot loop.
  const place = useCallback(({ scene }: ChartRenderContext<TrendPoint, string, number>) => {
    if (!renderMarkers) return;
    const xs: Record<string, number> = {};
    for (const date of markerDates) xs[date] = Math.round(scene.scales.x!.map(date) * 2) / 2;
    const next = { top: scene.chart.y, xs };
    setLayout((prev) => prev && prev.top === next.top && markerDates.every((d) => prev.xs[d] === xs[d]) && Object.keys(prev.xs).length === markerDates.length ? prev : next);
  }, [markerDates, renderMarkers]);
  const groups = useMemo(() => layout ? groupTrendMarkers(shown, layout.xs, layout.top, coarse ? 44 : 32) : [], [shown, layout, coarse]);
  const currentHour = currentTrendHour(interval, timezone);
  const download = () => {
    const url = URL.createObjectURL(new Blob([trendCsv(data, metric, metricLabel || metricLabels[metric], timezone, comparing, locale)], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `evumi-${metric}-${trendDate(data[0]?.date || "report", timezone).slice(0, 10)}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const thresholdsKey = thresholds?.map((t) => `${t.value}:${t.color}`).join("|") ?? "";
	const definition = useMemo(
		() => {
      const segments = trendLineSegments(data, currentHour);
      const shown = (value: number | null | undefined) => value == null ? '—' : formatValue ? formatValue(value) : String(value);
      const isolated = showIsolated && data.length > 1 ? data.filter((d, i) => d[metric] != null && data[i - 1]?.[metric] == null && data[i + 1]?.[metric] == null) : [];
      const yScale = trendYScale(data, metric, comparing, yFloor);
      const yMax = yScale.domain()[1] ?? 0;
      const visibleThresholds = (thresholds ?? []).filter((t) => t.value > 0 && t.value <= yMax);
			return defineChart({
        tooltip:{use:tooltip,className:'evumi-chart-tooltip',format:point=>{const d=point.datum as TrendPoint;return `${/^\d+$/.test(d.date)?new Date(Number(d.date)).toLocaleString((locale ?? getLocale()),{timeZone:timezone}):d.date} · ${metricLabel || metricLabels[metric]}: ${shown(d[metric])}${comparing?m.comparison_561354({}, { locale })+shown(d.comparison):''}`;}},
        ...(renderMarkers ? { margin: { top: markerBand + 8 } } : {}),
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
					lineY(segments.complete, {
						x: "date",
						y: (d: TrendPoint) => d[metric] ?? NaN,
						stroke: "var(--views-1)",
						strokeWidth: 2,
					}),
          ...(segments.current.length > 1 ? [lineY(segments.current, {
            x: "date",
            y: (d: TrendPoint) => d[metric] ?? NaN,
            stroke: "var(--views-1)",
            strokeWidth: 2,
            strokeDasharray: "4 4",
          })] : []),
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
          // Last, so the x domain keeps the series order (a point scale orders values as marks list them).
          ...(isolated.length ? [dot(isolated, { x: "date", y: (d: TrendPoint) => d[metric] ?? NaN, r: 4, fill: "var(--views-1)" })] : []),
          ...(visibleThresholds.map((t) =>
            decorative(ruleY([t.value], {
              stroke: t.color,
              strokeOpacity: 0.55,
              strokeWidth: 1,
              strokeDasharray: "4 4",
            })),
          )),
          ...(markerDates.length ? [decorative(ruleX(markerDates.map((date) => ({ date })), {
            x: "date",
            stroke: "var(--muted-foreground)",
            strokeOpacity: 0.55,
            strokeWidth: 1,
            strokeDasharray: "2 3",
          }))] : []),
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
										? new Date(Number(value)).toLocaleTimeString((locale ?? getLocale()), {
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
						scale: yScale,
						grid: { stroke: "var(--border)", strokeWidth: 1, strokeOpacity: 1 },
						axis: {
							line: false,
							ticks: {
								count: trendTickCount,
								size: 0,
								format: (value: number) =>
									formatValue
										? formatValue(value)
										: metric === "bounceRate"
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
			});
    },
		[data, metric, metricLabel, timezone, interval, comparing, currentHour, locale, markerDates, !!renderMarkers, formatValue, yFloor, showIsolated, thresholdsKey],
	);
	return (
		<div className="chart-frame min-w-0 px-2 pb-2 sm:px-5">
      <div className="mb-1 flex justify-end gap-1">
        {actions}
        <Button variant="ghost" size="icon-32" className="size-11 text-muted-foreground sm:size-8"
          aria-label={m.download_trend_csv_d1bcd7({}, { locale })} title={m.download_trend_csv_d1bcd7({}, { locale })} disabled={!data.length} onClick={download}>
          <Download className="size-4" />
        </Button>
      </div>
      <div className="relative">
			<Chart
				definition={definition}
				initialWidth={1000}
				height={renderMarkers ? 280 + markerBand : 280}
				ariaLabel={m.value_trend_397e41({p0: metricLabel || metricLabels[metric]}, { locale })}
				onRender={renderMarkers ? place : undefined}
				onSelect={onSelectDate ? (point) => { const date = (point?.datum as TrendPoint | undefined)?.date; if (date) onSelectDate(date); } : undefined}
			/>
        {renderMarkers && layout && groups.length > 0 && (
          <div className="pointer-events-none absolute inset-0">{renderMarkers(groups)}</div>
        )}
      </div>
      <div className="sr-only">
        <Table>
          <caption>{metricLabel || metricLabels[metric]}{m.trend_timezone_e51cb7({}, { locale })} {timezone}</caption>
          <TableHeader><TableRow><TableHead>{m.date_70d0c1({}, { locale })}</TableHead><TableHead>{metricLabel || metricLabels[metric]}</TableHead>{comparing && <TableHead>{m.comparison_period_fce625({}, { locale })}</TableHead>}</TableRow></TableHeader>
          <TableBody>{data.map(point => <TableRow key={point.date}>
            <TableCell>{trendDate(point.date, timezone)}</TableCell><TableCell>{point[metric] == null ? "—" : formatValue ? formatValue(point[metric]!) : point[metric]}</TableCell>
            {comparing && <TableCell>{point.comparison == null ? "—" : formatValue ? formatValue(point.comparison) : point.comparison}</TableCell>}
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
			ariaLabel={m.visitor_trend_for_the_last_159bfb()}
		/>
	);
}

export type VolumeChartPoint = {
	key: string;
	label: string;
	tooltipText: string;
	value: number;
};

/** Clean TanStack Charts area + line volume chart for error frequency and compact sidebar trends. */
export function VolumeChart({
	data,
	ariaLabel,
	compact = false,
	height,
}: {
	data: VolumeChartPoint[];
	ariaLabel: string;
	compact?: boolean;
	height?: number;
}) {
	const maxVal = Math.max(0, ...data.map((d) => d.value));
	const ceil = maxVal <= 2 ? 2 : maxVal <= 5 ? Math.ceil(maxVal) : (() => {
		const mag = 10 ** Math.floor(Math.log10(maxVal));
		const step = maxVal / mag <= 2 ? mag / 2 : mag;
		return Math.ceil(maxVal / step) * step;
	})();
	const singleSpike = useMemo(() => {
		const active = data.filter((d) => d.value > 0);
		return active.length === 1 ? active : [];
	}, [data]);
	const labelByKey = useMemo(() => new Map(data.map((d) => [d.key, d.label])), [data]);
	const tickKeys = useMemo(() => {
		if (!data.length) return [] as string[];
		if (data.length <= 5) return data.map((d) => d.key);
		const step = Math.ceil((data.length - 1) / 4);
		const indices: number[] = [];
		for (let i = 0; i < data.length; i += step) indices.push(i);
		const last = data.length - 1;
		if (indices[indices.length - 1] !== last) {
			if (last - indices[indices.length - 1]! < Math.max(2, Math.floor(step / 2))) {
				indices[indices.length - 1] = last;
			} else {
				indices.push(last);
			}
		}
		return indices.map((i) => data[i]!.key);
	}, [data]);
	const definition = useMemo(
		() =>
			defineChart({
				tooltip: {
					use: tooltip,
					className: "evumi-chart-tooltip",
					format: (point) => (point.datum as VolumeChartPoint).tooltipText,
				},
				marks: [
					areaY(data, {
						x: "key",
						y: "value",
						fill: "var(--views-1)",
						fillOpacity: 0.08,
					}),
					lineY(data, {
						x: "key",
						y: "value",
						stroke: "var(--views-1)",
						strokeWidth: compact ? 1.75 : 2,
					}),
					...(singleSpike.length
						? [dot(singleSpike, { x: "key", y: "value", r: 3.5, fill: "var(--views-1)" })]
						: []),
				],
				scales: {
					x: {
						scale: () => scalePoint<string>().padding(0),
						axis: compact
							? false
							: {
									line: false,
									ticks: {
										values: tickKeys,
										size: 0,
										format: (key: string) => labelByKey.get(key) ?? "",
									},
								},
					},
					y: {
						scale: scaleLinear().domain([0, ceil]).nice(compact ? 3 : 4),
						grid: compact ? undefined : { stroke: "var(--border)", strokeWidth: 1, strokeOpacity: 0.85 },
						axis: compact
							? false
							: {
									line: false,
									ticks: {
										count: 4,
										size: 0,
										format: (value: number) => (Number.isInteger(value) ? formatNumber(value) : ""),
									},
								},
					},
				},
			}),
		[data, singleSpike, labelByKey, tickKeys, ceil, compact],
	);
	return (
		<div className="chart-frame min-w-0">
			<Chart
				definition={definition}
				initialWidth={compact ? 260 : 760}
				height={height ?? (compact ? 64 : 152)}
				ariaLabel={ariaLabel}
			/>
		</div>
	);
}
