import { expect, test } from "bun:test";
import { trendCsv, trendDate } from "./trend-csv";
import type { TrendPoint } from "./index";
test("trend CSV uses site-local times and preserves zero, missing and comparison values", () => {
  const point: TrendPoint = { date: String(Date.parse("2026-10-15T16:00:00Z")), visitors: 0, pageviews: null, visits: 0, viewsPerVisit: null, bounceRate: null, visitDuration: null, comparison: null };
  expect(trendDate(point.date, "Asia/Shanghai")).toBe("2026-10-16 00:00:00");
  expect(trendDate("2026-10-15", "Asia/Shanghai")).toBe("2026-10-15");
  expect(trendCsv([point], "visitors", "独立访客", "Asia/Shanghai", true)).toBe('\ufeff"日期","时区","独立访客","对比周期"\r\n"2026-10-16 00:00:00","Asia/Shanghai","0",""');
  expect(trendCsv([point], "visitDuration", "访问时长", "UTC", false)).toContain('"访问时长 (秒)"');
});
test("trend CSV adds the UTC offset only to a repeated fall-back hour", () => {
  expect(trendDate(String(Date.parse("2026-11-01T05:00:00Z")), "America/New_York")).toBe("2026-11-01 01:00:00 -04:00");
  expect(trendDate(String(Date.parse("2026-11-01T06:00:00Z")), "America/New_York")).toBe("2026-11-01 01:00:00 -05:00");
  expect(trendDate(String(Date.parse("2026-11-01T07:00:00Z")), "America/New_York")).toBe("2026-11-01 02:00:00");
  expect(trendDate(String(Date.parse("2026-10-14T00:15:00Z")), "Asia/Kathmandu")).toBe("2026-10-14 06:00:00");
});
