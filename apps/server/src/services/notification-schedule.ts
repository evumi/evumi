import {
  anomalyLagMs,
  statsDate,
  statsDayStart,
  shiftStatsDate,
  type NotificationRuleConfig,
} from "@evumi/shared";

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
    const format = new Intl.DateTimeFormat("en-CA", {
      timeZone: config.timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
    });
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
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone: config.timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  for (let d = 0; d < 9; d++) {
    const target = shiftStatsDate(date, d);
    if (
      config.kind === "weekly" &&
      new Date(target + "T12:00:00Z").getUTCDay() !== config.weekday
    )
      continue;
    const start = statsDayStart(target, config.timezone),
      end = statsDayStart(shiftStatsDate(target, 1), config.timezone),
      minute = config.hour * 60 + config.minute;
    let resolved: number | null = null;
    for (let at = start; at < end; at += 60000) {
      const parts = format.formatToParts(at),
        wall =
          Number(parts.find((p) => p.type === "hour")!.value) * 60 +
          Number(parts.find((p) => p.type === "minute")!.value);
      if (wall >= minute) {
        resolved = at;
        break;
      }
    }
    // If DST springs forward across 23:xx into the next day, advance to `end` (instant after the gap).
    if (resolved === null) resolved = end;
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
