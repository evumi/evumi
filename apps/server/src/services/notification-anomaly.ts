import {
  anomalyHistoryStartDate,
  anomalyLagMs,
  anomalyMinSamples,
  anomalyWindow,
  anomalyWindowRange,
  detectAnomaly,
  statsDayStart,
  type AnomalyResult,
  type AnomalyWindow,
  type NotificationRuleConfig,
  type StatsFilter,
} from "@evumi/shared";
import type { AnalyticsQueryService } from "./analytics-query";
import { statsTimestamps } from "./analytics-query";

export type SiteAnomaly = AnomalyResult & {
  label: string;
  granularity: "hour" | "day";
  direction: "both" | "spike" | "drop";
  sensitivity: "low" | "medium" | "high";
};

/**
 * One bounded query per site: the metric by local hour or day from the start of the baseline
 * to the latest complete window, through the same authorized query service as every other rule.
 * Native events only, like the other alert rules (include.imports is false).
 */
export async function evaluateSiteAnomaly(
  queries: AnalyticsQueryService,
  userId: string,
  site: { id: string; timezone: string },
  config: NotificationRuleConfig,
  filters: StatsFilter[],
  at: number,
) {
  const window = anomalyWindow(at, site.timezone, config.anomalyGranularity),
    dimension = config.anomalyGranularity === "hour" ? "time:hour" : "time:day",
    start = statsDayStart(anomalyHistoryStartDate(window), site.timezone),
    end = at - anomalyLagMs;
  const series = await queries.query(userId, site.id, {
    metrics: [config.metric],
    filters,
    dimensions: [dimension],
    date_range: statsTimestamps({ start, end }),
    include: { imports: false, time_labels: true },
    order_by: [[dimension, "asc"]],
    pagination: { limit: 1000 },
  });
  const labels = (series.meta as { time_labels?: string[] }).time_labels ?? [];
  if (
    series.meta.pagination.nextOffset !== null ||
    !labels.length
  )
    throw new Error("Anomaly series is incomplete; evaluation deferred");
  const values = new Map<string, number>();
  for (const row of series.results) {
    const value = row.metrics[0];
    if (typeof value === "number" && value > 0)
      values.set(String(row.dimensions[0]), value);
  }
  const result = detectAnomaly({
    window,
    timezone: site.timezone,
    values,
    labels,
    direction: config.anomalyDirection,
    sensitivity: config.anomalySensitivity,
    minBaseline: config.minVisitors,
    conversions: config.metric === "events",
  });
  const anomaly: SiteAnomaly = {
    ...result,
    label: window.label,
    granularity: config.anomalyGranularity,
    direction: config.anomalyDirection,
    sensitivity: config.anomalySensitivity,
  };
  return { window, range: anomalyWindowRange(window, site.timezone), anomaly };
}

const copy = {
  en: {
    metric: { visitors: "Visitors", pageviews: "Pageviews", events: "Conversions" } as Record<string, string>,
    hour: "the last complete hour",
    day: "the last complete day",
    slotHour: "this hour of the week",
    slotDay: "this day of the week",
    sensitivity: { low: "low", medium: "medium", high: "high" },
  },
  zh: {
    metric: { visitors: "访客", pageviews: "页面浏览", events: "转化" } as Record<string, string>,
    hour: "最近一个完整小时",
    day: "最近一个完整日",
    slotHour: "每周同一小时",
    slotDay: "每周同一天",
    sensitivity: { low: "低", medium: "中", high: "高" },
  },
};
const number = (value: number) => Math.round(value).toLocaleString("en-US");

/** One plain sentence: observed value, expected range, baseline period and sensitivity. */
export function anomalySentence(
  language: "en" | "zh",
  metric: string,
  a: SiteAnomaly,
  recovered = false,
) {
  const c = copy[language],
    name = c.metric[metric] ?? metric,
    zh = language === "zh",
    when = `${a.granularity === "hour" ? c.hour : c.day} (${a.label.slice(0, a.granularity === "hour" ? 16 : 10)})`,
    slot = a.granularity === "hour" ? c.slotHour : c.slotDay,
    sens = c.sensitivity[a.sensitivity];
  if (a.state === "learning" || a.state === "skipped")
    return zh
      ? `学习中：${slot}的历史还不足（已有 ${a.samples} 周，至少需要 ${anomalyMinSamples} 周），暂不判断。`
      : `Learning: not enough history for ${slot} yet (${a.samples} of ${anomalyMinSamples} weeks needed), so nothing is judged.`;
  const expected = number(a.expected ?? 0);
  if (a.state === "low_volume")
    return zh
      ? `流量过低，暂不判断：${slot}的预期${name}仅为 ${expected}，低于设定的最小基线。`
      : `Too quiet to judge: the expected ${name.toLowerCase()} for ${slot} is only ${expected}, below the minimum baseline.`;
  const range = `${number(a.low ?? 0)}–${number(a.high ?? 0)}`,
    weeks = `${a.weeks}`;
  const basis = zh
    ? `过去 ${weeks} 周${slot}的中位数；灵敏度：${sens}`
    : `median of ${slot} over the previous ${weeks} weeks; ${sens} sensitivity`;
  const observed = number(a.observed ?? 0);
  if (recovered)
    return zh
      ? `${name}已回到预期范围：${when}为 ${observed}，预期 ${range}（${basis}）。`
      : `${name} is back within the expected range: ${observed} in ${when}, expected ${range} (${basis}).`;
  if (a.state === "normal")
    return zh
      ? `${name}处于预期范围内：${when}为 ${observed}，预期 ${range}（${basis}）。`
      : `${name} is within the expected range: ${observed} in ${when}, expected ${range} (${basis}).`;
  const direction =
    a.state === "spike" ? (zh ? "高于" : "above") : zh ? "低于" : "below";
  return zh
    ? `${name}在${when}为 ${observed}，${direction}预期范围 ${range}（${basis}）。`
    : `${name} totaled ${observed} in ${when}, ${direction} the expected range of ${range} (${basis}).`;
}

export type { AnomalyWindow };
