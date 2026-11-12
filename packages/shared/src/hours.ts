/**
 * Longest a tracker may hold an event before delivering it (evumi_qt). The tracker
 * bundle keeps its own DELIVERY_TTL with the same value; a test keeps them equal.
 * Receipt deduplication windows are derived from it.
 */
export const DELIVERY_QUEUE_LIMIT_MS = 300_000;

// Hourly chart buckets shared by the analytics service and the dashboard.
//
// A bucket starts at every local hour mark and at every UTC-offset change, so a
// repeated fall-back hour, or an hour shortened by a half-hour DST change, is its own
// bucket. Each bucket is keyed by its start instant (epoch ms), never by a local
// wall-clock string, because local strings are ambiguous during fall-back.
const hour = 3_600_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

/** Local wall-clock time minus UTC at an instant, in milliseconds. */
export function zoneOffset(at: number, timezone: string) {
  let format = formatters.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    formatters.set(timezone, format);
  }
  const parts: Record<string, number> = {};
  for (const part of format.formatToParts(at)) parts[part.type] = Number(part.value);
  const local = Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
  return local - Math.floor(at / 1000) * 1000;
}

/** First instant in (from, to] whose offset differs from the offset at `from`. */
function offsetChange(from: number, to: number, timezone: string) {
  const before = zoneOffset(from, timezone);
  // Zone transitions happen on whole seconds; search in seconds.
  let low = Math.floor(from / 1000), high = Math.ceil(to / 1000);
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (zoneOffset(middle * 1000, timezone) === before) low = middle;
    else high = middle;
  }
  return high * 1000;
}

/** Start instant of the bucket that contains `at`. */
export function hourBucketStart(at: number, timezone: string) {
  const offset = zoneOffset(at, timezone);
  const mark = at - ((((at + offset) % hour) + hour) % hour);
  // The local hour began under another offset: this bucket starts at the change.
  return zoneOffset(mark, timezone) === offset ? mark : offsetChange(mark, at, timezone);
}

function nextHourBucket(start: number, timezone: string) {
  const offset = zoneOffset(start, timezone);
  const mark = start - ((((start + offset) % hour) + hour) % hour) + hour;
  return zoneOffset(mark, timezone) === offset ? mark : offsetChange(start, mark, timezone);
}

/** Ordered bucket start instants covering [start, end). The first may precede `start`. */
export function hourBuckets(start: number, end: number, timezone: string, limit = 10_000) {
  const buckets: number[] = [];
  for (let at = hourBucketStart(start, timezone); at < end; at = nextHourBucket(at, timezone)) {
    if (buckets.length >= limit) throw new Error("Too many hourly buckets for this range");
    buckets.push(at);
  }
  return buckets;
}

/**
 * UTC offsets in effect over [start, end), as [from instant, offset ms] segments in
 * ascending order. The first segment also applies before `start`, the last after `end`.
 * Zones change offset at most once a day, so this steps daily and pins each change
 * to the second, like offsetChange.
 */
export function zoneOffsetSegments(start: number, end: number, timezone: string, limit = 10_000) {
  const day = 86_400_000;
  const segments: Array<[number, number]> = [[start, zoneOffset(start, timezone)]];
  for (let at = start; at < end; at += day) {
    const next = Math.min(at + day, end);
    if (zoneOffset(next, timezone) === segments.at(-1)![1]) continue;
    const change = offsetChange(at, next, timezone);
    if (segments.length >= limit) throw new Error("Too many offset changes for this range");
    segments.push([change, zoneOffset(change, timezone)]);
  }
  return segments;
}

/** True when the local wall-clock time of `at` also occurs at another instant. */
export function ambiguousLocalTime(at: number, timezone: string) {
  const offset = zoneOffset(at, timezone);
  for (const other of [zoneOffset(at - 6 * hour, timezone), zoneOffset(at + 6 * hour, timezone)]) {
    if (other !== offset && zoneOffset(at + offset - other, timezone) === other) return true;
  }
  return false;
}
