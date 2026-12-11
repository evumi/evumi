import { expect, test } from "bun:test";
import { stackedSeries, statusMix } from "./crawlers";

test("status codes are grouped by class in a fixed order", () => {
  expect(statusMix([{ status: 404, requests: 2 }, { status: 200, requests: 5 }, { status: 301, requests: 1 }, { status: 204, requests: 1 }, { status: 503, requests: 3 }]))
    .toEqual([{ statusClass: "2xx", requests: 6 }, { statusClass: "3xx", requests: 1 }, { statusClass: "4xx", requests: 2 }, { statusClass: "5xx", requests: 3 }]);
});

test("the busiest operators stay separate and the rest become one stack", () => {
  const series = [
    { bucket: "2026-12-01", operator: "OpenAI", requests: 5 },
    { bucket: "2026-12-01", operator: "Anthropic", requests: 3 },
    { bucket: "2026-12-01", operator: "Meta", requests: 1 },
    { bucket: "2026-12-02", operator: "OpenAI", requests: 2 },
    { bucket: "2026-12-02", operator: "Amazon", requests: 4 },
  ];
  const stacked = stackedSeries({ series }, 2);
  expect(stacked.operators).toEqual(["OpenAI", "Amazon"]);
  expect(stacked.hasOther).toBe(true);
  expect(stacked.bars.map((b) => b.total)).toEqual([9, 6]);
  expect(stacked.bars[1]!.parts).toEqual([{ operator: "OpenAI", requests: 2 }, { operator: "Amazon", requests: 4 }, { operator: null, requests: 0 }]);
});
