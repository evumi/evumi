import { expect, test } from "bun:test";
import { hourBuckets } from "@evumi/shared";
import { annotationBucket, annotationMarkers, zonedInputInstant, zonedInputValue } from "./annotations";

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
  expect(annotationMarkers([annotation("in", start), annotation("late", end), annotation("early", start - 1)], hours, { start, end }, tz))
    .toEqual([{ id: "in", date: String(start) }]);
});
