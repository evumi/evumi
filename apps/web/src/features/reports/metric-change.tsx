import { ArrowDownRight, ArrowRight, ArrowUpRight } from "lucide-react";
import * as m from "@evumi/i18n/messages";
import { metricChange } from "../../lib/metric-comparison";

export function MetricChange({ current, previous, reverse, lowerIsBetter = false, description, locale }: {
  current: number | null;
  previous: number | null | undefined;
  /** Bounce rate: a percentage-point change where a decrease is the improvement. */
  reverse: boolean;
  /** A relative change where a decrease is the improvement, such as a load time. */
  lowerIsBetter?: boolean;
  description: string;
  locale?: "en" | "zh-CN";
}) {
  const change = metricChange(current, previous, reverse);
  if (change === null) return <span title={description} className="text-xs font-normal text-muted-foreground">—</span>;
  const Icon = change > 0 ? ArrowUpRight : change < 0 ? ArrowDownRight : ArrowRight;
  const value = reverse ? m.metric_percentage_points({ value: String(Math.abs(change)) }, { locale }) : `${Math.abs(change)}%`;
  const direction = change > 0 ? m.metric_comparison_increase({ value }, { locale }) : change < 0 ? m.metric_comparison_decrease({ value }, { locale }) : m.metric_comparison_unchanged({}, { locale });
  const tone = change === 0 ? "text-muted-foreground" : (change > 0) !== (reverse || lowerIsBetter) ? "text-success" : "text-destructive";
  return <span title={`${description} · ${direction}`} aria-label={`${description} · ${direction}`} className="inline-flex shrink-0 items-center gap-1 text-xs font-normal tabular-nums text-muted-foreground">
    <Icon aria-hidden="true" className={`size-4 ${tone}`} />
    <span aria-hidden="true">{Math.abs(change)}{reverse ? " pp" : "%"}</span>
  </span>;
}
