import { expect, test } from "bun:test";
import { metricChange, metricComparisonRange } from "../../apps/web/src/lib/metric-comparison";
import { reportRange } from "../../apps/web/src/lib/report-range";

test("metric deltas compare today with the same local cutoff without opting into chart comparison", () => {
  const now = Date.parse("2026-10-20T09:07:15+08:00");
  const range = reportRange({}, now, "Asia/Shanghai");
  const previous = metricComparisonRange({}, range, "Asia/Shanghai")!;
  expect(previous.start).toBe(Date.parse("2026-10-19T00:00:00+08:00"));
  expect(previous.end).toBe(Date.parse("2026-10-19T09:07:15+08:00"));
});

test("previous day preserves the local cutoff across daylight saving", () => {
  const range = reportRange({ period: "today" }, Date.parse("2026-03-09T09:00:00-04:00"), "America/New_York");
  const previous = metricComparisonRange({ period: "today" }, range, "America/New_York")!;
  expect(previous.start).toBe(Date.parse("2026-03-08T00:00:00-05:00"));
  expect(previous.end).toBe(Date.parse("2026-03-08T09:00:00-04:00"));
});

test("explicit comparison dates replace the default and realtime/all-time have no implicit baseline", () => {
  const range = reportRange({ period: "yesterday" }, Date.parse("2026-10-20T09:00:00+08:00"), "Asia/Shanghai");
  const previous = metricComparisonRange({ period: "yesterday", comparison: "custom", compareFrom: "2026-10-01", compareTo: "2026-10-03" }, range, "Asia/Shanghai")!;
  expect(previous.start).toBe(Date.parse("2026-10-01T00:00:00+08:00"));
  expect(previous.end).toBe(Date.parse("2026-10-04T00:00:00+08:00"));
  expect(metricComparisonRange({ period: "realtime" }, range, "Asia/Shanghai")).toBeUndefined();
  expect(metricComparisonRange({ period: "all" }, range, "Asia/Shanghai")).toBeUndefined();
});

test("changes distinguish percentages, percentage points, zero baselines and unavailable values", () => {
  expect(metricChange(191, 210)).toBe(-9);
  expect(metricChange(93, 82, true)).toBe(11);
  expect(metricChange(80, 93, true)).toBe(-13);
  expect(metricChange(1.07, 1.7)).toBe(-37);
  expect(metricChange(19, 76)).toBe(-75);
  expect(metricChange(5, 0)).toBe(100);
  expect(metricChange(0, 0)).toBe(0);
  expect(metricChange(0, 5)).toBe(-100);
  expect(metricChange(0, 0, true)).toBeNull();
  expect(metricChange(null, 5)).toBeNull();
  expect(metricChange(5, undefined)).toBeNull();
  expect(metricChange(NaN, 5)).toBeNull();
});
