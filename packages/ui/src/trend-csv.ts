import * as m from "@evumi/i18n/messages";
import { ambiguousLocalTime, zoneOffset } from "@evumi/shared";
import type { TrendMetric, TrendPoint } from "./index";

const MAX_CACHED_TZ_FORMATTERS = 64;
const trendDateFormatters = new Map<string, Intl.DateTimeFormat>();

function trendDateFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = trendDateFormatters.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    });
    if (trendDateFormatters.size >= MAX_CACHED_TZ_FORMATTERS) {
      const oldest = trendDateFormatters.keys().next().value;
      if (oldest !== undefined) trendDateFormatters.delete(oldest);
    }
    trendDateFormatters.set(timezone, fmt);
  }
  return fmt;
}

export function trendDate(value: string, timezone: string) {
  if (!/^\d+$/.test(value)) return value;
  const parts = trendDateFormatter(timezone).formatToParts(Number(value));
  const part = (type: string) => parts.find(p => p.type === type)?.value;
  const local = `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}:${part("second")}`;
  // A repeated fall-back hour needs its UTC offset to stay distinguishable.
  if (!ambiguousLocalTime(Number(value), timezone)) return local;
  const offset = zoneOffset(Number(value), timezone) / 60000, abs = Math.abs(offset);
  return `${local} ${offset < 0 ? "-" : "+"}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

export function trendCsv(data: TrendPoint[], metric: TrendMetric, label: string, timezone: string, comparing: boolean, locale?: "en" | "zh-CN") {
  const unit = metric === "bounceRate" ? " (%)" : metric === "visitDuration" ? m.seconds_f16c53({}, { locale }) : "";
  const rows: unknown[][] = [[m.date_70d0c1({}, { locale }), m.timezone_b5d72c({}, { locale }), label + unit, ...(comparing ? [m.comparison_period_fce625({}, { locale }) + unit] : [])],
    ...data.map(point => [trendDate(point.date, timezone), timezone, point[metric], ...(comparing ? [point.comparison] : [])])];
  const cell = (value: unknown) => {
    let text = value == null ? "" : String(value);
    if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  };
  return "\ufeff" + rows.map(row => row.map(cell).join(",")).join("\r\n");
}
