import { ArrowDownRight, ArrowRight, ArrowUpRight } from "lucide-react";
import * as m from "@evumi/i18n/messages";
import { metricChange } from "../../lib/metric-comparison";

export function MetricChange({ current, previous, reverse, description }: {
  current: number | null;
  previous: number | null | undefined;
  reverse: boolean;
  description: string;
}) {
  const change = metricChange(current, previous, reverse);
  if (change === null) return <span title={description} className="text-xs font-normal text-muted-foreground">—</span>;
  const Icon = change > 0 ? ArrowUpRight : change < 0 ? ArrowDownRight : ArrowRight;
  const value = reverse ? m.metric_percentage_points({ value: String(Math.abs(change)) }) : `${Math.abs(change)}%`;
  const direction = change > 0 ? m.metric_comparison_increase({ value }) : change < 0 ? m.metric_comparison_decrease({ value }) : m.metric_comparison_unchanged();
  const tone = change === 0 ? "text-muted-foreground" : (change > 0) !== reverse ? "text-success" : "text-destructive";
  return <span title={`${description} · ${direction}`} aria-label={`${description} · ${direction}`} className="inline-flex shrink-0 items-center gap-1 text-xs font-normal tabular-nums text-muted-foreground">
    <Icon aria-hidden="true" className={`size-4 ${tone}`} />
    <span aria-hidden="true">{Math.abs(change)}{reverse ? " pp" : "%"}</span>
  </span>;
}
