import { expect, test } from "bun:test";
import { hourBuckets } from "@evumi/shared";
import { annotationBucket, annotationListStart, annotationMarkers, bucketEnd, zonedInputInstant, zonedInputValue } from "./annotations";
import { reportRange, seriesPoints } from "./report-range";

test("datetime-local values round-trip in the site timezone, across DST changes", () => {
  const at = Date.UTC(2026, 10, 24, 3, 7);
  expect(zonedInputValue(at, "Asia/Tokyo")).toBe("2026-11-24T12:07");
  expect(zonedInputInstant("2026-11-24T12:07", "Asia/Tokyo")).toBe(at);
  expect(zonedInputInstant("2026-11-24T12:07", "UTC")).toBe(Date.UTC(2026, 10, 24, 12, 7));
  // New York: 02:30 does not exist on 8 March 2026 and 01:30 happens twice on 1 November 2026.
  expect(zonedInputInstant("2026-03-08T02:30", "America/New_York")).toBe(Date.UTC(2026, 2, 8, 7, 30));
  expect(zonedInputInstant("2026-11-01T01:30", "America/New_York")).toBe(Date.UTC(2026, 10, 1, 5, 30));
  expect(zonedInputInstant("2026-07-01T09:00", "America/New_York")).toBe(Date.UTC(2026, 6, 1, 13));
  for (const bad of ["", "2026-02-30T10:00", "2026-11-24 10:00", "2026-11-24T10:00:00"]) expect(zonedInputInstant(bad, "UTC")).toBeNull();
});

test("annotations land in the hourly, daily or monthly bucket that contains them", () => {
  const tz = "Asia/Shanghai";
  const start = Date.UTC(2026, 10, 23, 16), end = Date.UTC(2026, 10, 24, 16); // 24 November in Shanghai
  const hours = [...hourBuckets(start, end, tz)].map(String);
  expect(annotationBucket(Date.UTC(2026, 10, 24, 2, 59), hours, tz)).toBe(String(Date.UTC(2026, 10, 24, 2)));
  expect(annotationBucket(start - 1, hours, tz)).toBeUndefined();
  const days = ["2026-11-22", "2026-11-23", "2026-11-24"];
  // 23:30 UTC on the 23rd is already the 24th in Shanghai.
  expect(annotationBucket(Date.UTC(2026, 10, 23, 23, 30), days, tz)).toBe("2026-11-24");
  expect(annotationBucket(Date.UTC(2026, 10, 23, 15, 59), days, tz)).toBe("2026-11-23");
  const months = ["2026-09-01", "2026-10-01", "2026-11-01"];
  expect(annotationBucket(Date.UTC(2026, 9, 31, 17), months, tz)).toBe("2026-11-01");
  expect(annotationBucket(Date.UTC(2026, 9, 15), months, tz)).toBe("2026-10-01");
  const annotation = (id: string, timestamp: number) => ({ id, timestamp } as never);
  expect(annotationMarkers([annotation("in", start), annotation("late", end), annotation("early", start - 1)], hours, { start, end, interval: "hour" }, tz))
    .toEqual([{ id: "in", date: String(start) }]);
});

test("a live range shows an annotation added after its last refresh, up to the end of its last bucket", () => {
  const tz = "Asia/Shanghai";
  const refreshed = Date.UTC(2026, 10, 24, 3, 10, 5); // 11:10:05 in Shanghai
  const range = reportRange({ period: "today" }, refreshed, tz);
  const keys = seriesPoints<{ date: string }>([], range, tz, {}).map((p) => p.date);
  const annotation = (id: string, timestamp: number) => ({ id, timestamp } as never);
  const hour = String(Date.UTC(2026, 10, 24, 3));
  // Added 20 seconds after the refresh, the "today" range still ends at the refresh.
  expect(annotationMarkers([annotation("now", refreshed + 20000), annotation("next hour", Date.UTC(2026, 10, 24, 4))], keys, range, tz))
    .toEqual([{ id: "now", date: hour }]);
  expect(bucketEnd(hour, "hour", tz)).toBe(Date.UTC(2026, 10, 24, 4));
  expect(bucketEnd(String(refreshed - 5000), "minute", tz)).toBe(refreshed + 55000);
  expect(bucketEnd("2026-11-24", "day", tz)).toBe(Date.UTC(2026, 10, 24, 16));
  expect(bucketEnd("2026-11-01", "month", tz)).toBe(Date.UTC(2026, 10, 30, 16));
  // Daily and monthly live ranges: today and this month run to their ends.
  const month = reportRange({ period: "month" }, refreshed, tz);
  expect(annotationMarkers([annotation("tonight", Date.UTC(2026, 10, 24, 12))], seriesPoints<{ date: string }>([], month, tz, {}).map((p) => p.date), month, tz))
    .toEqual([{ id: "tonight", date: "2026-11-24" }]);
  // A past range keeps its end.
  const yesterday = reportRange({ period: "yesterday" }, refreshed, tz);
  expect(annotationMarkers([annotation("today", yesterday.end)], seriesPoints<{ date: string }>([], yesterday, tz, {}).map((p) => p.date), yesterday, tz)).toEqual([]);
});

test("rolling ranges request the annotation list from a start that only changes once a day", () => {
  const tz = "America/New_York";
  const at = Date.UTC(2026, 10, 24, 15, 0, 0);
  const starts = [0, 5000, 30000, 3600000].map((later) => annotationListStart(reportRange({ period: "realtime" }, at + later, tz).start, tz));
  expect(new Set(starts).size).toBe(1);
  expect(starts[0]).toBe(Date.UTC(2026, 10, 24, 5)); // midnight on 24 November in New York
  const day = annotationListStart(reportRange({ period: "24h" }, at, tz).start, tz);
  expect(day).toBe(Date.UTC(2026, 10, 23, 5));
  expect(annotationListStart(reportRange({ period: "24h" }, at + 30000, tz).start, tz)).toBe(day);
  // Calendar ranges already start at midnight; "all" from the epoch never goes negative.
  const today = reportRange({ period: "today" }, at, tz);
  expect(annotationListStart(today.start, tz)).toBe(today.start);
  expect(annotationListStart(0, "Asia/Tokyo")).toBe(0);
});
