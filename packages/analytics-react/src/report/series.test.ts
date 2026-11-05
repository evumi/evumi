import { describe, expect, test } from "bun:test";
import { chartSeries } from "./series";
import type { OverviewSeriesPoint } from "../types";

const point = (date: string): OverviewSeriesPoint => ({ date, visitors: 1, visits: 1, pageviews: 1, viewsPerVisit: 1, bounceRate: null, visitDuration: null });

describe("chart series dates", () => {
  test("normalizes API calendar timestamps without shifting the day", () => {
    expect(chartSeries([point("2026-10-07T00:00:00.000Z"), point("2026-10-08")], "day").map((p) => p.date)).toEqual(["2026-10-07", "2026-10-08"]);
    expect(chartSeries([point("2026-10-01T00:00:00.000Z")], "month")[0]?.date).toBe("2026-10-01");
  });
  test("preserves epoch buckets and converts timestamp instants for hourly data", () => {
    const iso = "2026-11-01T06:00:00.000Z";
    expect(chartSeries([point(iso), point("1793512800000")], "hour").map((p) => p.date)).toEqual([String(Date.parse(iso)), "1793512800000"]);
  });
});
