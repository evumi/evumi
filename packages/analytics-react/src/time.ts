import type { ReportInterval } from "./types";

export const dayMs = 86_400_000;

export type RangePreset = "today" | "24h" | "7d" | "28d" | "month" | "12mo" | "all";
export type DateRange = { start: number; end: number; interval: ReportInterval };

export function calendarDate(at: number, timezone: string) {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** First instant of a local calendar date, including DST transitions. */
export function firstInstantOn(date: string, timezone: string) {
  const utc = Date.parse(`${date}T00:00:00Z`);
  let low = utc - 2 * dayMs;
  let high = utc + 2 * dayMs;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (calendarDate(mid, timezone) < date) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function shiftDate(date: string, days: number) {
  return new Date(Date.parse(`${date}T12:00:00Z`) + days * dayMs).toISOString().slice(0, 10);
}

/** Start of the local day that is `days` calendar days ending today, inclusive. */
export function calendarStart(now: number, days: number, timezone: string) {
  return firstInstantOn(shiftDate(calendarDate(now, timezone), 1 - days), timezone);
}

/** Report API v1 caps every range at 366 days, so "all" looks back at most this far. */
const allDays = 365;

// Same bounds as Evumi's own periods, so "Open in Evumi" shows the range the card showed:
// 7d and 28d are whole days ending yesterday; 12mo starts on the first of the month 11 months back.
function presetBounds(preset: RangePreset, now: number, timezone: string, firstEvent: number | null) {
  const today = calendarDate(now, timezone);
  switch (preset) {
    case "24h":
      return { start: now - dayMs, end: now };
    case "today":
      return { start: firstInstantOn(today, timezone), end: now };
    case "7d":
    case "28d":
      return {
        start: firstInstantOn(shiftDate(today, -parseInt(preset)), timezone),
        end: firstInstantOn(today, timezone),
      };
    case "month":
      return { start: firstInstantOn(today.slice(0, 8) + "01", timezone), end: now };
    case "12mo":
      return { start: firstInstantOn(monthShift(today.slice(0, 8) + "01", -11), timezone), end: now };
    case "all": {
      const oldest = calendarStart(now, allDays, timezone);
      return { start: firstEvent === null ? oldest : Math.max(firstEvent, oldest), end: now };
    }
  }
}

function monthShift(date: string, months: number) {
  const [year, month] = date.split("-").map(Number) as [number, number];
  const at = new Date(Date.UTC(year, month - 1 + months, 1));
  return at.toISOString().slice(0, 10);
}

export function intervalFor(start: number, end: number): ReportInterval {
  return end - start <= 2 * dayMs ? "hour" : "day";
}

/** Minute precision keeps query keys stable between renders. */
export function roundToMinute(at: number) {
  return Math.floor(at / 60_000) * 60_000;
}

/** `firstEvent` bounds the "all" preset; Report API v1 caps every range at 366 days. */
export function resolveRange(
  range: { preset: RangePreset } | { start: string; end: string },
  timezone: string,
  now = Date.now(),
  firstEvent: number | null = null,
): DateRange {
  const minute = roundToMinute(now);
  const { start, end } =
    "preset" in range
      ? presetBounds(range.preset, minute, timezone, firstEvent)
      : { start: firstInstantOn(range.start, timezone), end: firstInstantOn(shiftDate(range.end, 1), timezone) };
  return { start, end, interval: intervalFor(start, end) };
}
