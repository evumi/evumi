import type { TrendMetric, TrendPoint } from "./index";

export function trendDate(value: string, timezone: string) {
  if (!/^\d+$/.test(value)) return value;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(Number(value));
  const part = (type: string) => parts.find(p => p.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}:${part("second")}`;
}

export function trendCsv(data: TrendPoint[], metric: TrendMetric, label: string, timezone: string, comparing: boolean) {
  const unit = metric === "bounceRate" ? " (%)" : metric === "visitDuration" ? " (秒)" : "";
  const rows: unknown[][] = [["日期", "时区", label + unit, ...(comparing ? ["对比周期" + unit] : [])],
    ...data.map(point => [trendDate(point.date, timezone), timezone, point[metric], ...(comparing ? [point.comparison] : [])])];
  const cell = (value: unknown) => {
    let text = value == null ? "" : String(value);
    if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  };
  return "\ufeff" + rows.map(row => row.map(cell).join(",")).join("\r\n");
}
