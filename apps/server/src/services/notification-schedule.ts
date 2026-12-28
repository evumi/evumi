import {
  anomalyLagMs,
  statsDate,
  statsDayStart,
  shiftStatsDate,
  zoneOffsetSegments,
  type NotificationRuleConfig,
} from "@evumi/shared";

const anomalyHourFormatters = new Map<string, Intl.DateTimeFormat>();
function anomalyHourFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = anomalyHourFormatters.get(timezone);
  if (fmt) {
    anomalyHourFormatters.delete(timezone);
    anomalyHourFormatters.set(timezone, fmt);
    return fmt;
  }
  fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  });
  anomalyHourFormatters.set(timezone, fmt);
  if (anomalyHourFormatters.size > 64) {
    anomalyHourFormatters.delete(anomalyHourFormatters.keys().next().value!);
  }
  return fmt;
}

/** O(1) wall-clock resolution using `zoneOffsetSegments`: skips spring-forward gaps and picks the first occurrence on fall-back overlaps. */
function resolveDayMinute(
  target: string,
  start: number,
  end: number,
  minute: number,
  timezone: string,
): number {
  const [y, mo, da] = target.split("-").map(Number);
  const targetLocalMs = Date.UTC(y!, mo! - 1, da!) + minute * 60_000;
  const segments = zoneOffsetSegments(start, end, timezone);
  for (let i = 0; i < segments.length; i++) {
    const [segStart, offsetMs] = segments[i]!;
    const segEnd = i + 1 < segments.length ? segments[i + 1]![0] : end;
    const candidate = targetLocalMs - offsetMs;
    if (candidate < segStart) {
      const offsetFromStart = Math.max(0, segStart - start);
      const aligned = start + Math.ceil(offsetFromStart / 60_000) * 60_000;
      return aligned < end ? aligned : end;
    }
    if (candidate < segEnd) {
      return candidate;
    }
  }
  return end;
}

/** One occurrence per local date. Skipped local times move forward; repeated times use the first occurrence. */
export function nextNotificationOccurrence(
  config: NotificationRuleConfig,
  after: number,
) {
  if (config.kind === "anomaly") {
    if (config.anomalyGranularity === "day") {
      const date = statsDate(after, config.timezone);
      for (let d = 0; d < 3; d++) {
        const at =
          statsDayStart(shiftStatsDate(date, d), config.timezone) +
          anomalyLagMs;
        if (at > after) return at;
      }
      throw new Error("Unable to resolve anomaly schedule");
    }
    const format = anomalyHourFormatter(config.timezone);
    const slot = (t: number) => {
      const parts = format.formatToParts(t),
        get = (type: string) => parts.find((p) => p.type === type)!.value;
      return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}`;
    };
    const base = Math.floor((after - anomalyLagMs) / 900000) * 900000;
    let prev = slot(base - 900000);
    for (let step = 0; step < 16; step++) {
      const boundary = base + step * 900000,
        current = slot(boundary);
      if (current !== prev) {
        prev = current;
        const at = boundary + anomalyLagMs;
        if (at > after) return at;
      }
    }
    throw new Error("Unable to resolve anomaly schedule");
  }
  if (!["daily", "weekly"].includes(config.kind))
    return Math.floor(after / 300000) * 300000 + 300000;
  const date = statsDate(after, config.timezone);
  const minute = config.hour * 60 + config.minute;
  for (let d = 0; d < 9; d++) {
    const target = shiftStatsDate(date, d);
    if (
      config.kind === "weekly" &&
      new Date(target + "T12:00:00Z").getUTCDay() !== config.weekday
    )
      continue;
    const start = statsDayStart(target, config.timezone),
      end = statsDayStart(shiftStatsDate(target, 1), config.timezone);
    const resolved = resolveDayMinute(target, start, end, minute, config.timezone);
    if (resolved > after) return resolved;
  }
  throw new Error("Unable to resolve notification schedule");
}
export function notificationWindow(
  config: NotificationRuleConfig,
  timezone: string,
  at: number,
) {
  if (config.kind === "daily" || config.kind === "weekly") {
    const date = statsDate(at, timezone);
    return {
      start: statsDayStart(
        shiftStatsDate(date, config.kind === "weekly" ? -7 : -1),
        timezone,
      ),
      end: statsDayStart(date, timezone),
    };
  }
  const end = Math.floor(at / 300000) * 300000 - 120000;
  return { start: end - config.windowMinutes * 60000, end };
}
