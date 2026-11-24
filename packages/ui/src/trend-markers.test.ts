import { expect, test } from "bun:test";
import { groupTrendMarkers, markerBand } from "./trend-markers";

test("markers closer than one target width share a target placed at the first of them", () => {
  const xs = { a: 10, b: 25, c: 40, d: 41, e: 200 };
  const markers = [{ id: "5", date: "e" }, { id: "1", date: "a" }, { id: "2", date: "b" }, { id: "3", date: "c" }, { id: "4", date: "d" }, { id: "x", date: "missing" }];
  expect(groupTrendMarkers(markers, xs, 40, 30)).toEqual([
    { ids: ["1", "2"], dates: ["a", "b"], x: 10, y: 40 - markerBand / 2 },
    { ids: ["3", "4"], dates: ["c", "d"], x: 40, y: 40 - markerBand / 2 },
    { ids: ["5"], dates: ["e"], x: 200, y: 40 - markerBand / 2 },
  ]);
  // Larger touch targets group sooner; markers on one bucket always share a target.
  expect(groupTrendMarkers(markers, xs, 40, 44).map((g) => g.ids)).toEqual([["1", "2", "3", "4"], ["5"]]);
  expect(groupTrendMarkers([{ id: "1", date: "a" }, { id: "2", date: "a" }], xs, 40, 1)).toMatchObject([{ ids: ["1", "2"], dates: ["a"] }]);
});
