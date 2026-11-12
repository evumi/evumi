import { expect, test } from "bun:test";
import { ambiguousLocalTime, hourBucketStart, hourBuckets, zoneOffset, zoneOffsetSegments } from "./hours";

const z = (iso: string) => Date.parse(iso);
const utc = (keys: number[]) => keys.map((k) => new Date(k).toISOString().slice(11, 16));

test("fall-back keeps the repeated local hour as two buckets", () => {
  // America/New_York, 2026-11-01: 01:00-02:00 local happens twice (EDT, then EST).
  expect(utc(hourBuckets(z("2026-11-01T04:00:00Z"), z("2026-11-01T08:00:00Z"), "America/New_York")))
    .toEqual(["04:00", "05:00", "06:00", "07:00"]);
  expect(hourBucketStart(z("2026-11-01T05:15:00Z"), "America/New_York")).toBe(z("2026-11-01T05:00:00Z"));
  expect(hourBucketStart(z("2026-11-01T06:15:00Z"), "America/New_York")).toBe(z("2026-11-01T06:00:00Z"));
  expect(ambiguousLocalTime(z("2026-11-01T05:15:00Z"), "America/New_York")).toBe(true);
  expect(ambiguousLocalTime(z("2026-11-01T06:15:00Z"), "America/New_York")).toBe(true);
  expect(ambiguousLocalTime(z("2026-11-01T08:15:00Z"), "America/New_York")).toBe(false);
});

test("spring-forward skips the missing local hour without a gap", () => {
  // 2026-03-08 02:00 EST jumps to 03:00 EDT at 07:00Z.
  expect(utc(hourBuckets(z("2026-03-08T05:00:00Z"), z("2026-03-08T09:00:00Z"), "America/New_York")))
    .toEqual(["05:00", "06:00", "07:00", "08:00"]);
});

test("half-hour DST changes start a bucket at the change", () => {
  // Australia/Lord_Howe 2026-10-04: 02:00 (+10:30) becomes 02:30 (+11:00) at 15:30Z.
  expect(utc(hourBuckets(z("2026-10-03T13:30:00Z"), z("2026-10-03T18:00:00Z"), "Australia/Lord_Howe")))
    .toEqual(["13:30", "14:30", "15:30", "16:00", "17:00"]);
  expect(hourBucketStart(z("2026-10-03T15:45:00Z"), "Australia/Lord_Howe")).toBe(z("2026-10-03T15:30:00Z"));
  // 2027-04-04: 02:00 (+11:00) becomes 01:30 (+10:30) at 15:00Z; 01:30-02:00 repeats.
  expect(utc(hourBuckets(z("2027-04-03T13:00:00Z"), z("2027-04-03T17:00:00Z"), "Australia/Lord_Howe")))
    .toEqual(["13:00", "14:00", "15:00", "15:30", "16:30"]);
});

test("fractional fixed offsets and whole-hour zones use local hour marks", () => {
  for (const [timezone, midnight] of [
    ["Asia/Kolkata", "2026-10-14T00:00:00+05:30"],
    ["Asia/Kathmandu", "2026-10-14T00:00:00+05:45"],
    ["Asia/Shanghai", "2026-10-14T00:00:00+08:00"],
  ] as const) {
    const start = z(midnight), keys = hourBuckets(start, start + 86_400_000, timezone);
    expect(keys).toEqual(Array.from({ length: 24 }, (_, i) => start + i * 3_600_000));
  }
  // A rolling range starts in the bucket that contains its first instant.
  expect(hourBuckets(z("2026-10-14T06:47:00Z"), z("2026-10-14T07:47:00Z"), "Asia/Kathmandu"))
    .toEqual([z("2026-10-14T06:15:00Z"), z("2026-10-14T07:15:00Z")]);
});

test("every instant belongs to the latest bucket start, and buckets never exceed an hour", () => {
  for (const [timezone, from] of [
    ["America/New_York", "2026-10-31T12:00:00Z"], ["America/New_York", "2026-03-07T12:00:00Z"],
    ["Australia/Lord_Howe", "2026-10-03T00:00:00Z"], ["Australia/Lord_Howe", "2027-04-03T00:00:00Z"],
    ["Asia/Kathmandu", "2026-10-14T00:00:00Z"], ["Europe/London", "2026-10-25T00:00:00Z"],
  ] as const) {
    const start = z(from), end = start + 48 * 3_600_000, keys = hourBuckets(start, end, timezone);
    for (let i = 1; i < keys.length; i++) expect(keys[i]! - keys[i - 1]!).toBeLessThanOrEqual(3_600_000);
    for (let at = start; at < end; at += 7 * 60_000 + 13_000) {
      const expected = keys.filter((k) => k <= at).at(-1);
      expect(hourBucketStart(at, timezone)).toBe(expected!);
    }
    // Each bucket starts on a local hour mark or exactly where the offset changes.
    for (const k of keys) {
      const local = (k + zoneOffset(k, timezone)) % 3_600_000;
      expect(local === 0 || zoneOffset(k - 1000, timezone) !== zoneOffset(k, timezone)).toBe(true);
    }
  }
});

test("offset segments match zoneOffset at every instant of the range", () => {
  for (const [timezone, from, days, changes] of [
    ["America/New_York", "2026-01-01T00:00:00Z", 365, 2], ["Australia/Lord_Howe", "2026-01-01T00:00:00Z", 730, 4],
    ["Europe/London", "2026-03-29T00:59:59Z", 1, 1], ["Asia/Shanghai", "2020-01-01T00:00:00Z", 3650, 0],
    ["Asia/Kathmandu", "2026-01-01T00:00:00Z", 30, 0],
  ] as const) {
    const start = z(from), end = start + days * 86_400_000, segments = zoneOffsetSegments(start, end, timezone);
    expect(segments.length - 1).toBe(changes);
    const at = (t: number) => segments.filter(([from]) => from <= t).at(-1)?.[1] ?? segments[0]![1];
    for (let t = start; t < end; t += 3_600_000 + 17_000) expect(at(t)).toBe(zoneOffset(t, timezone));
    // Each change is pinned to the second it happens.
    for (const [from] of segments.slice(1)) expect(zoneOffset(from - 1000, timezone)).not.toBe(zoneOffset(from, timezone));
  }
});
