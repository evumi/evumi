import { useEffect, useMemo, useRef, useState } from "react";
import { defineChart, areaX } from "@tanstack/charts";
import { scaleLinear } from "@tanstack/charts/scales/linear";
import { Chart } from "@tanstack/charts/react";

type Result = {
  coverage?: { totalSessions: number; analyzedSessions: number; excludedAmbiguousSessions: number; timestampOnlySessions: number };
  steps: { name: string; count: number; rate: number | null; continuation: number | null; dropped: number | null }[];
  counting: "sessions" | "visitors";
  mode: string;
  pendingSessions: number;
  medianSeconds: number | null;
  p90Seconds: number | null;
};
const number = (n: number) => new Intl.NumberFormat("zh-CN").format(n);
const percent = (n: number | null) => n === null ? "—" : `${n.toFixed(1)}%`;

export function FunnelChart({ result }: { result: Result }) {
  const labels = useRef<HTMLOListElement>(null);
  const [rowHeight, setRowHeight] = useState(112);
  useEffect(() => {
    const contents = [...(labels.current?.querySelectorAll<HTMLElement>("[data-funnel-label]") ?? [])];
    const measure = () => setRowHeight(Math.max(88, ...contents.map((element) => Math.ceil(element.getBoundingClientRect().height) + 20)));
    const observer = new ResizeObserver(measure);
    contents.forEach((element) => observer.observe(element));
    measure();
    return () => observer.disconnect();
  }, [result.steps]);
  const definition = useMemo(() => defineChart({
    marks: result.steps.map((step, i) => {
      // Width expresses the share of entrants; zero steps never get a fake width.
      const current = (step.rate ?? 0) / 2;
      const next = (result.steps[i + 1]?.rate ?? step.rate ?? 0) / 2;
      return areaX([
        { y: i + 0.025, left: -current, right: current },
        { y: i + 0.975, left: -next, right: next },
      ], { y: "y", x1: "left", x2: "right", fill: "var(--views-1)", fillOpacity: 1 - i * 0.055 });
    }),
    scales: {
      x: { scale: scaleLinear().domain([-50, 50]), axis: false },
      y: { scale: scaleLinear().domain([result.steps.length, 0]), axis: false },
    },
    margin: 0,
  }), [result.steps]);
  return <>
    {!!result.coverage?.excludedAmbiguousSessions && <p className="mb-4 text-xs leading-5 text-muted-foreground">已分析 {number(result.coverage.analyzedSessions)} / {number(result.coverage.totalSessions)} 个候选会话；{number(result.coverage.excludedAmbiguousSessions)} 个历史会话包含同秒事件，因顺序不明已排除。</p>}
    {result.steps[0]?.count === 0 && <p className="mb-4 text-sm text-muted-foreground">可分析的会话中尚无漏斗入口</p>}
    <div className="grid min-w-0 grid-cols-[minmax(72px,0.8fr)_minmax(0,1.2fr)] items-start gap-4 sm:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] sm:gap-8">
      <div className="min-w-0" aria-hidden="true">
        <Chart definition={definition} height={result.steps.length * rowHeight} initialWidth={480} ariaLabel="转化漏斗，宽度表示占入口比例" />
      </div>
      <ol ref={labels} className="min-w-0">
        {result.steps.map((step, i) => <li key={i} className="flex min-w-0 flex-col justify-center" style={{ height: rowHeight }}>
          <div data-funnel-label className="min-w-0">
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="text-xs tabular-nums text-muted-foreground">{i + 1}.</span>
            <span className="truncate text-sm font-medium" title={step.name}>{step.name}</span>
          </div>
          <div className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 tabular-nums">
            <strong className="min-w-0 text-lg font-semibold [overflow-wrap:anywhere]">{number(step.count)}<span className="ml-1 whitespace-nowrap text-xs font-normal text-muted-foreground">{result.counting === "sessions" ? "次会话" : "位日访客"}</span></strong>
            <span className="text-sm">{percent(step.rate)}</span>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {i === 0 ? "漏斗入口" : result.mode === "flexible" ? "占入口比例 · 可跳步" : `${percent(step.continuation)} 继续 · ${step.dropped === null ? "—" : number(step.dropped)} 流失`}
          </p>
          </div>
        </li>)}
      </ol>
    </div>
    <div className="mt-5 flex flex-wrap gap-x-5 gap-y-2 border-t border-border pt-4 text-xs text-muted-foreground">
      <span>完成耗时中位数 {result.medianSeconds === null ? "—" : `${result.medianSeconds.toFixed(1)} 秒`}</span>
      <span>P90 {result.p90Seconds === null ? "—" : `${result.p90Seconds.toFixed(1)} 秒`}</span>
      {result.pendingSessions > 0 && <span>{number(result.pendingSessions)} 个会话仍在更新</span>}
      {result.mode === "flexible" && <span>中间步骤可跳过，因此宽度可能回升</span>}
    </div>
  </>;
}
