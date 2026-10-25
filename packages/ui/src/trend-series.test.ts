import { expect, test } from "bun:test";
import type { TrendPoint } from "./index";
import { currentTrendHour, trendLineSegments, trendTickCount, trendYScale } from "./trend-series";

const point = (visitors: number | null, date = "2026-10-25", comparison?: number): TrendPoint => ({
  date, visitors, comparison, visits: visitors, pageviews: visitors,
  viewsPerVisit: null, bounceRate: null, visitDuration: null,
});
const hour = (date: string) => String(Date.parse(date));

test("a peak of 95 has a visible 100 tick and grid line", () => {
  const scale = trendYScale([point(48), point(95)], "visitors", false);
  expect(scale.domain()).toEqual([0, 100]);
  expect(scale.ticks(trendTickCount)).toEqual([0, 20, 40, 60, 80, 100]);
});

test("a peak of 128 keeps readable intermediate ticks instead of only 0, 50 and 100", () => {
  const scale = trendYScale([point(48), point(128)], "visitors", false);
  expect(scale.domain()).toEqual([0, 140]);
  expect(scale.ticks(trendTickCount)).toEqual([0, 20, 40, 60, 80, 100, 120, 140]);
});

test("the top tick covers visible comparisons, small values and single points", () => {
  const data = [point(48, "2026-10-24", 215), point(95)];
  expect(trendYScale(data, "visitors", false).domain()).toEqual([0, 100]);
  expect(trendYScale(data, "visitors", true).domain()).toEqual([0, 250]);
  for (const peak of [0, 1, 2, 95, 100, 101, 9999]) {
    const scale = trendYScale([point(peak)], "visitors", false);
    expect(scale.ticks(trendTickCount).at(-1)).toBe(scale.domain()[1]);
    expect(scale.domain()[1]).toBeGreaterThanOrEqual(peak);
  }
  expect(trendYScale([point(null)], "bounceRate", false).domain()).toEqual([0, 100]);
  const ratios = [point(0), { ...point(0), viewsPerVisit: 2.34 }];
  expect(trendYScale(ratios, "viewsPerVisit", false).domain()).toEqual([0, 2.5]);
});

test("only the current hour's incoming segment is incomplete", () => {
  const data = [point(23, hour("2026-10-25T02:00:00Z")), point(48, hour("2026-10-25T03:00:00Z")), point(95, hour("2026-10-25T04:00:00Z"))];
  const current = currentTrendHour("hour", "Asia/Shanghai", Date.parse("2026-10-25T04:25:00Z"));
  expect(trendLineSegments(data, current)).toEqual({ complete: data.slice(0, 2), current: data.slice(1) });
  // Once that hour ends, yesterday/custom historical endpoints stay solid too.
  expect(trendLineSegments(data, currentTrendHour("hour", "Asia/Shanghai", Date.parse("2026-10-25T05:00:00Z")))).toEqual({ complete: data, current: [] });
  expect(trendLineSegments(data, currentTrendHour("day", "Asia/Shanghai"))).toEqual({ complete: data, current: [] });
  const missing = [point(null, data[1]!.date), data[2]!];
  expect(trendLineSegments(missing, current).current).toEqual(missing);
  expect(trendLineSegments([], current)).toEqual({ complete: [], current: [] });
  expect(trendLineSegments([data[2]!], current)).toEqual({ complete: [], current: [data[2]!] });
});

test("current hours use site boundaries including fractional offsets and DST", () => {
  expect(currentTrendHour("hour", "Asia/Kathmandu", Date.parse("2026-10-25T04:25:00Z"))).toBe(Date.parse("2026-10-25T04:15:00Z"));
  const repeated = [point(48, hour("2026-11-01T05:00:00Z")), point(95, hour("2026-11-01T06:00:00Z"))];
  const current = currentTrendHour("hour", "America/New_York", Date.parse("2026-11-01T06:25:00Z"));
  expect(current).toBe(Date.parse("2026-11-01T06:00:00Z"));
  expect(trendLineSegments(repeated, current).complete).toEqual([repeated[0]!]);
});
