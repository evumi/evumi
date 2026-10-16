import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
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
const number = (n: number) => new Intl.NumberFormat(getLocale()).format(n);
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
    {!!result.coverage?.excludedAmbiguousSessions && <p className="mb-4 text-xs leading-5 text-muted-foreground">{m.analyzed_4660f2()} {number(result.coverage.analyzedSessions)} / {number(result.coverage.totalSessions)} {m.candidate_sessions_f422f2()}{number(result.coverage.excludedAmbiguousSessions)} {m.historical_sessions_were_excluded_because_5ec529()}</p>}
    {result.steps[0]?.count === 0 && <p className="mb-4 text-sm text-muted-foreground">{m.no_eligible_sessions_have_entered_fa23db()}</p>}
    <div className="grid min-w-0 grid-cols-[minmax(72px,0.8fr)_minmax(0,1.2fr)] items-start gap-4 sm:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] sm:gap-8">
      <div className="min-w-0" aria-hidden="true">
        <Chart definition={definition} height={result.steps.length * rowHeight} initialWidth={480} ariaLabel={m.conversion_funnel_width_represents_the_c97b6e()} />
      </div>
      <ol ref={labels} className="min-w-0">
        {result.steps.map((step, i) => <li key={i} className="flex min-w-0 flex-col justify-center" style={{ height: rowHeight }}>
          <div data-funnel-label className="min-w-0">
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="text-xs tabular-nums text-muted-foreground">{i + 1}.</span>
            <span className="truncate text-sm font-medium" title={step.name}>{step.name}</span>
          </div>
          <div className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 tabular-nums">
            <strong className="min-w-0 text-lg font-semibold [overflow-wrap:anywhere]">{number(step.count)}<span className="ml-1 whitespace-nowrap text-xs font-normal text-muted-foreground">{result.counting === "sessions" ? m.sessions_399efd() : m.daily_visitors_0bf1cc()}</span></strong>
            <span className="text-sm">{percent(step.rate)}</span>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {i === 0 ? m.funnel_entry_c47019() : result.mode === "flexible" ? m.share_of_entries_skipped_steps_329f91() : m.value_continued_value_dropped_off_1e48e1({p0: percent(step.continuation), p1: step.dropped === null ? "—" : number(step.dropped)})}
          </p>
          </div>
        </li>)}
      </ol>
    </div>
    <div className="mt-5 flex flex-wrap gap-x-5 gap-y-2 border-t border-border pt-4 text-xs text-muted-foreground">
      <span>{m.median_time_to_complete_a821a2()} {result.medianSeconds === null ? "—" : m.value_seconds_67d54f({p0: result.medianSeconds.toFixed(1)})}</span>
      <span>P90 {result.p90Seconds === null ? "—" : m.value_seconds_67d54f({p0: result.p90Seconds.toFixed(1)})}</span>
      {result.pendingSessions > 0 && <span>{number(result.pendingSessions)} {m.sessions_are_still_updating_ba86e6()}</span>}
      {result.mode === "flexible" && <span>{m.intermediate_steps_can_be_skipped_c1f8c1()}</span>}
    </div>
  </>;
}
