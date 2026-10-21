import { expect, test } from "bun:test";
import { reportCsv } from "./report-export";
import type { DimensionReport } from "@evumi/shared";

test("breakdown CSV keeps server order, exact counts, rates, seconds and unavailable cells", () => {
  const report: DimensionReport = { dimension: "browser", hasMore: true, totalVisitors: 6001, rows: [
    { name: 'Safari,"Mobile"', visitors: 1, pageviews: 3, events: 3, bounceRate: 0, visitDuration: 135.5 },
    { name: "=formula", visitors: 6000, pageviews: 6000, events: null, bounceRate: null, visitDuration: null },
  ] };
  expect(reportCsv(report).split("\r\n")).toEqual([
    '"name","visitors","pageviews","events","bounce_rate","visit_duration_seconds"',
    '"Safari,""Mobile""","1","3","3","0","135.5"',
    '"\'=formula","6000","6000","","",""',
  ]);
  expect(reportCsv({ ...report, dimension: "event" }).split("\r\n")[0]).toBe('"name","visitors","pageviews","events"');
});
