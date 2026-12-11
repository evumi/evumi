import { segmentFilters, siteGoals, type ControlDatabase } from "@evumi/db";
import {
  dimensions,
  expandSegmentFilters,
  HttpError,
  reportFiltersToStats,
  shiftStatsDate,
  statsDate,
  statsDayStart,
  validDashboardFilters,
  validFilters,
  type DashboardFilter,
  type Site,
  type StatsFilter,
} from "@evumi/shared";
import { z } from "zod";

export type AskContext = {
  start: number;
  end: number;
  label?: string;
  filters?: unknown[];
};

export const ASK_DATE_PRESETS = [
  "dashboard",
  "today",
  "yesterday",
  "24h",
  "7d",
  "28d",
  "30d",
  "91d",
  "month",
  "lastmonth",
  "year",
  "6mo",
  "12mo",
] as const;

export type AskDatePreset = (typeof ASK_DATE_PRESETS)[number];
export type AskDateRange = AskDatePreset | [string, string];

export const askDateRangeSchema = z
  .union([
    z.enum(ASK_DATE_PRESETS),
    z.tuple([
      z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD"),
      z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD"),
    ]),
  ])
  .default("dashboard")
  .describe(
    'Period in the site timezone. Defaults to "dashboard" (active dashboard period). Presets: today, yesterday, 24h, 7d, 28d, 30d, 91d, month, lastmonth, year, 6mo, 12mo. Or an explicit inclusive date pair ["YYYY-MM-DD", "YYYY-MM-DD"] (max 366 days).',
  );

export const askFilterDimensionSchema = z.union([
  z.enum([...dimensions, "goal", "segment"]),
  z.string().startsWith("prop:").min(6).max(205),
]);

export const askFilterSchema = z.object({
  dimension: askFilterDimensionSchema,
  operator: z.enum(["is", "is_not", "contains", "does_not_contain", "is_set", "is_not_set"]),
  values: z.array(z.string().max(2000)).max(20),
});

export const askFiltersSchema = z
  .array(askFilterSchema)
  .max(12)
  .describe(
    'Optional AND filters matching the dashboard filter shape: { dimension, operator, values }. Countries use ISO alpha-2 (e.g. "US", "CN"). Custom properties use "prop:<key>". Goals use saved goal IDs with operator "is". Segments use { dimension: "segment", operator: "is", values: [segmentId] }. Use [] for is_set / is_not_set.',
  );

export type AskFilter = z.infer<typeof askFilterSchema>;

export type ResolvedAskDateRange = {
  start: number;
  end: number;
  from: string;
  to: string;
  timezone: string;
  days: number;
  /** Stats v2 date_range representation (inclusive timestamps or dates). */
  statsDateRange: [string, string];
  /** Set when an "All time" or >366-day dashboard range was clamped to the maximum Ask window. */
  clamped?: {
    requestedFrom: string;
    requestedTo: string;
    maxDays: number;
  };
};

const DAY_MS = 86_400_000;
export const ASK_MAX_DAYS = 366;
export const ASK_CLAMPED_DASHBOARD_DAYS = 365;

export function askDayCount(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / DAY_MS) + 1;
}

function calendarBounds(from: string, to: string, timezone: string): ResolvedAskDateRange {
  // Validate BOTH calendar dates strictly before shifting (prevents invalid rollover like 2026-02-30).
  const start = statsDayStart(from, timezone);
  statsDayStart(to, timezone);
  const end = statsDayStart(shiftStatsDate(to, 1), timezone);
  if (end <= start) throw new HttpError(400, "End date must not be before start date");
  const days = askDayCount(from, to);
  if (days > ASK_MAX_DAYS) throw new HttpError(400, `Date range exceeds ${ASK_MAX_DAYS} days`);
  return { start, end, from, to, timezone, days, statsDateRange: [from, to] };
}

function shiftMonth(ym: string, deltaMonths: number): string {
  const [y, m] = ym.split("-").map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + deltaMonths, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

/**
 * Resolves the unified Ask date range into UTC half-open [start, end) ms,
 * site-local inclusive [from, to] calendar dates, and an equivalent Stats v2 date_range.
 */
export function resolveAskDateRange(
  range: AskDateRange | undefined,
  timezone: string,
  context: Pick<AskContext, "start" | "end">,
  now = Date.now(),
): ResolvedAskDateRange {
  const effective = range ?? "dashboard";
  const today = statsDate(now, timezone);

  if (Array.isArray(effective)) {
    return calendarBounds(effective[0], effective[1], timezone);
  }

  if (effective === "dashboard") {
    const start = context.start;
    const end = context.end;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) {
      throw new HttpError(400, "Invalid dashboard date range");
    }
    const from = statsDate(start, timezone);
    const to = statsDate(end - 1, timezone);
    // Validate calendar day count rather than raw ms span so 366-day ranges spanning a DST fall-back are accepted.
    const days = askDayCount(from, to);
    if (days > ASK_MAX_DAYS) {
      // Clamp "All time" (start === 0) or >366-day dashboard ranges to the most recent 365 calendar days ending at `end`
      // so default "dashboard" tool calls succeed and stay under 366*24h even across DST fall-backs.
      const clampedFrom = shiftStatsDate(to, -(ASK_CLAMPED_DASHBOARD_DAYS - 1));
      const clampedStart = Math.max(0, statsDayStart(clampedFrom, timezone));
      const clampedDays = askDayCount(clampedFrom, to);
      const exactCalendar =
        clampedStart === statsDayStart(clampedFrom, timezone) &&
        end === statsDayStart(shiftStatsDate(to, 1), timezone);
      return {
        start: clampedStart,
        end,
        from: clampedFrom,
        to,
        timezone,
        days: clampedDays,
        statsDateRange: exactCalendar
          ? [clampedFrom, to]
          : [new Date(clampedStart).toISOString(), new Date(end - 1).toISOString()],
        clamped: {
          requestedFrom: start === 0 ? "all_time" : from,
          requestedTo: to,
          maxDays: ASK_MAX_DAYS,
        },
      };
    }
    const exactCalendar =
      start === statsDayStart(from, timezone) &&
      end === statsDayStart(shiftStatsDate(to, 1), timezone);
    return {
      start,
      end,
      from,
      to,
      timezone,
      days,
      statsDateRange: exactCalendar
        ? [from, to]
        : [new Date(start).toISOString(), new Date(end - 1).toISOString()],
    };
  }

  if (effective === "today") {
    const start = statsDayStart(today, timezone);
    const end = Math.max(start + 1, now + 1);
    return {
      start,
      end,
      from: today,
      to: today,
      timezone,
      days: 1,
      statsDateRange: [new Date(start).toISOString(), new Date(end - 1).toISOString()],
    };
  }

  if (effective === "yesterday") {
    const y = shiftStatsDate(today, -1);
    return calendarBounds(y, y, timezone);
  }

  if (effective === "24h") {
    const end = now + 1;
    const start = Math.max(0, now - DAY_MS);
    const from = statsDate(start, timezone);
    const to = statsDate(end - 1, timezone);
    return {
      start,
      end,
      from,
      to,
      timezone,
      days: askDayCount(from, to),
      statsDateRange: [new Date(start).toISOString(), new Date(end - 1).toISOString()],
    };
  }

  const monthFirst = `${today.slice(0, 7)}-01`;
  if (effective === "month") {
    const start = statsDayStart(monthFirst, timezone);
    const end = Math.max(start + 1, now + 1);
    return {
      start,
      end,
      from: monthFirst,
      to: today,
      timezone,
      days: askDayCount(monthFirst, today),
      statsDateRange: [new Date(start).toISOString(), new Date(end - 1).toISOString()],
    };
  }
  if (effective === "lastmonth") {
    const prevMonth = shiftMonth(today.slice(0, 7), -1);
    return calendarBounds(prevMonth, shiftStatsDate(monthFirst, -1), timezone);
  }
  if (effective === "year") {
    const yearFirst = `${today.slice(0, 4)}-01-01`;
    const start = statsDayStart(yearFirst, timezone);
    const end = Math.max(start + 1, now + 1);
    return {
      start,
      end,
      from: yearFirst,
      to: today,
      timezone,
      days: askDayCount(yearFirst, today),
      statsDateRange: [new Date(start).toISOString(), new Date(end - 1).toISOString()],
    };
  }
  if (effective === "6mo" || effective === "12mo") {
    const months = effective === "6mo" ? 6 : 12;
    const from = shiftMonth(today.slice(0, 7), -months);
    const to = shiftStatsDate(monthFirst, -1);
    return calendarBounds(from, to, timezone);
  }

  // Rolling complete days before today: 7d, 28d, 30d, 91d (matching Stats v2 semantics)
  const rollingDays = Number.parseInt(effective, 10);
  const from = shiftStatsDate(today, -rollingDays);
  const to = shiftStatsDate(today, -1);
  return calendarBounds(from, to, timezone);
}

function parseDashboardFilters(raw: unknown[] | undefined): DashboardFilter[] {
  if (!raw?.length) return [];
  const parsed: DashboardFilter[] = [];
  for (const item of raw) {
    const result = askFilterSchema.safeParse(item);
    if (!result.success) continue;
    try {
      const [valid] = validDashboardFilters([result.data]);
      if (valid) parsed.push(valid);
    } catch {
      // Ignore malformed dashboard URL filters from client context.
    }
  }
  return parsed;
}

/** Merges optional dashboard filters with explicit tool filters into DashboardFilter[] for ReportService. */
export function toReportFilters(
  filters: AskFilter[] | undefined,
  useDashboardFilters: boolean | undefined,
  context: Pick<AskContext, "filters">,
): DashboardFilter[] | undefined {
  const merged = [
    ...(useDashboardFilters ? parseDashboardFilters(context.filters) : []),
    ...(filters ?? []),
  ];
  if (!merged.length) return undefined;
  return validDashboardFilters(merged);
}

/**
 * Translates unified AskFilter[] (including saved segments & dashboard filters) into Stats v2
 * StatsFilter[] and appends any optional advanced Stats v2 filter expressions.
 */
export function toStatsFilters(
  db: ControlDatabase,
  userId: string,
  site: Pick<Site, "id">,
  filters: AskFilter[] | undefined,
  useDashboardFilters: boolean | undefined,
  context: Pick<AskContext, "filters">,
  advancedFilters?: unknown[],
): unknown[] {
  const combined = toReportFilters(filters, useDashboardFilters, context);
  const out: unknown[] = [];
  if (combined?.length) {
    const expanded = expandSegmentFilters(combined, (id) =>
      segmentFilters(db, userId, site.id, id),
    );
    const validated = validFilters(expanded);
    const statsFilters: StatsFilter[] = reportFiltersToStats(validated, siteGoals(db, site.id));
    out.push(...statsFilters);
  }
  if (advancedFilters?.length) {
    out.push(...advancedFilters);
  }
  return out;
}

/**
 * Caps tool result text using 2/3 head + 1/3 tail preservation so trailing totals,
 * meta summaries, and pagination notes survive truncation.
 */
export function capHeadTail(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const notice = `\n...[truncated ${text.length - maxChars} of ${text.length} chars; narrow date_range, add filters, or lower limit]...\n`;
  const budget = Math.max(200, maxChars - notice.length);
  const headChars = Math.floor((budget * 2) / 3);
  const tailChars = Math.max(0, budget - headChars);
  return {
    text: text.slice(0, headChars) + notice + (tailChars > 0 ? text.slice(-tailChars) : ""),
    truncated: true,
  };
}
