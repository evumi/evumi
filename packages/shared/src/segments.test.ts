import { expect, test } from "bun:test";
import { HttpError, validStatsQuery } from "./index";
import { expandSegmentFilters, expandStatsSegmentFilters, reportFiltersToStats, validDashboardFilters, validSegmentInput } from "./segments";
import type { ReportFilter } from "./reports";

const status = (run: () => unknown) => {
  try { run(); } catch (error) { return error instanceof HttpError ? error.status : 500; }
  return 200;
};
const page: ReportFilter = { dimension: "page", operator: "is", values: ["/pricing"] };
const segment = (id: string) => ({ dimension: "segment", operator: "is", values: [id] });

test("dashboard filters keep segment references in place and validate everything else", () => {
  expect(validDashboardFilters([page, segment("a"), { dimension: "country", operator: "is", values: ["CN"] }]))
    .toEqual([page, segment("a"), { dimension: "country", operator: "is", values: ["CN"] }] as never);
  for (const bad of [[segment("")], [{ ...segment("a"), operator: "is_not" }], [{ ...segment("a"), values: ["a", "b"] }], [{ dimension: "nope", operator: "is", values: ["x"] }]])
    expect(status(() => validDashboardFilters(bad))).toBe(400);
});

test("segments expand into their filters and still respect the filter limit", () => {
  const stored: Record<string, ReportFilter[]> = { a: [page, { dimension: "country", operator: "is", values: ["CN"] }] };
  const resolve = (id: string) => { if (!stored[id]) throw new HttpError(404, "Segment not found"); return stored[id]; };
  const source: ReportFilter = { dimension: "source", operator: "is", values: ["Google"] };
  expect(expandSegmentFilters([source, segment("a")], resolve)).toEqual([source, ...stored.a!]);
  // Lists without segments are returned untouched for the ordinary validator.
  const plain = [{ dimension: "nope" }];
  expect(expandSegmentFilters(plain, resolve)).toBe(plain);
  expect(status(() => expandSegmentFilters([segment("missing")], resolve))).toBe(404);
  expect(status(() => expandSegmentFilters([...Array.from({ length: 11 }, () => source), segment("a")], resolve))).toBe(400);
});

test("segment input requires a trimmed name and report filters without nested segments", () => {
  expect(validSegmentInput({ name: " Paid ", filters: [page] })).toEqual({ name: "Paid", type: "personal", filters: [page] });
  expect(validSegmentInput({ type: "site" }, true)).toEqual({ type: "site" });
  for (const bad of [{ name: "x", filters: [segment("a")] }, { name: "a\nb", filters: [page] }, { name: "x" }, { name: "x", filters: [page], extra: 1 }])
    expect(status(() => validSegmentInput(bad))).toBe(400);
});

test("stored filters translate to Stats v2 filters that pass Stats validation", () => {
  const goals = [{ id: "g1", name: "Signup", kind: "event" as const, value: "Signup" }];
  const filters: ReportFilter[] = [
    page,
    { dimension: "source", operator: "is_not", values: ["", "Bing"] },
    { dimension: "city", operator: "contains", values: ["Bei"] },
    { dimension: "utm_medium", operator: "does_not_contain", values: ["cpc"] },
    { dimension: "prop:plan", operator: "is_set", values: [] },
    { dimension: "device", operator: "is_not_set", values: [] },
    { dimension: "goal", operator: "is", values: ["g1"] },
  ];
  const stats = reportFiltersToStats(filters, goals as never);
  expect(stats).toEqual([
    ["is", "event:page", ["/pricing"]],
    ["is_not", "visit:source", ["Direct / None", "Bing"]],
    ["contains", "visit:city_name", ["Bei"]],
    ["contains_not", "visit:utm_medium", ["cpc"]],
    ["is_not", "event:props:plan", ["(none)"]],
    ["is", "visit:device", [""]],
    ["is", "event:goal", ["Signup"]],
  ] as never);
  expect(validStatsQuery({ site_id: "x", metrics: ["visitors"], date_range: "7d", filters: stats }).filters).toEqual(stats);
  expect(status(() => reportFiltersToStats([{ dimension: "goal", operator: "is", values: ["gone"] }], goals as never))).toBe(404);
});

test("Stats segment filters expand at the top level only", () => {
  const resolve = (id: string) => { if (id !== "a") throw new HttpError(404, "Segment not found"); return [["is", "event:page", ["/a"]]] as never; };
  expect(expandStatsSegmentFilters([["is", "visit:country", ["CN"]], ["is", "segment", ["a"]]], resolve))
    .toEqual([["is", "visit:country", ["CN"]], ["is", "event:page", ["/a"]]]);
  // A page literally named "segment" is a value, not a segment reference.
  const literal = [["or", [["is", "event:page", ["/x", "segment"]]]]];
  expect(expandStatsSegmentFilters(literal, resolve)).toEqual(literal);
  expect(status(() => expandStatsSegmentFilters([["not", ["is", "segment", ["a"]]]], resolve))).toBe(400);
  expect(status(() => expandStatsSegmentFilters([["is_not", "segment", ["a"]]], resolve))).toBe(400);
  expect(status(() => expandStatsSegmentFilters([["is", "segment", ["a", "b"]]], resolve))).toBe(400);
  expect(status(() => expandStatsSegmentFilters([["is", "segment", ["b"]]], resolve))).toBe(404);
});
