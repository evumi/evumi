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

test("breakdown CSV includes revenue and page engagement columns when present", () => {
  const pageReport: DimensionReport = {
    dimension: "page",
    hasMore: false,
    totalVisitors: 100,
    rows: [
      {
        name: "/pricing",
        visitors: 80,
        pageviews: 120,
        events: 120,
        bounceRate: 25,
        visitDuration: 90,
        timeOnPage: 42.5,
        scrollDepth: 78,
        reportingRevenue: { currency: "USD", total: 199.5, average: 99.75 },
      },
      {
        name: "/docs",
        visitors: 20,
        pageviews: 30,
        events: 30,
        bounceRate: 40,
        visitDuration: 60,
        timeOnPage: null,
        scrollDepth: null,
        revenue: [
          { currency: "EUR", total: 50, average: 50, conversions: 1 },
          { currency: "USD", total: 20, average: 20, conversions: 1 },
        ],
      },
    ],
  };
  expect(reportCsv(pageReport).split("\r\n")).toEqual([
    '"name","visitors","pageviews","events","bounce_rate","visit_duration_seconds","time_on_page_seconds","scroll_depth_percent","revenue_total","revenue_currency"',
    '"/pricing","80","120","120","25","90","42.5","78","199.5","USD"',
    '"/docs","20","30","30","40","60","","","50; 20","EUR; USD"',
  ]);

  const eventWithSingleRevenue: DimensionReport = {
    dimension: "event",
    hasMore: false,
    totalVisitors: 10,
    rows: [
      {
        name: "Purchase",
        visitors: 10,
        pageviews: 0,
        events: 12,
        revenue: [{ currency: "USD", total: 499, average: 41.58, conversions: 12 }],
      },
    ],
  };
  expect(reportCsv(eventWithSingleRevenue).split("\r\n")).toEqual([
    '"name","visitors","pageviews","events","revenue_total","revenue_currency"',
    '"Purchase","10","0","12","499","USD"',
  ]);
});
