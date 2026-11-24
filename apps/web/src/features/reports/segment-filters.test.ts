import { expect, test } from "bun:test";
import type { DashboardFilter, ReportFilter, SavedSegment } from "@evumi/shared";
import { applySegment, expandedFilterCount, filtersAfterSegmentUpdate, fitFilterLimit } from "./segment-filters";

const page = (n: number): ReportFilter => ({ dimension: "page", operator: "is", values: ["/" + n] });
const ref = (id: string): DashboardFilter => ({ dimension: "segment", operator: "is", values: [id] });
const saved = (id: string, filters: number): SavedSegment => ({
  id, siteId: "site", name: id, type: "personal", filters: Array.from({ length: filters }, (_, i) => page(100 + i)),
  createdBy: null, createdByName: null, createdAt: 0, updatedAt: 0, canEdit: true,
});

test("applied segments count as their stored filters toward the 12-filter limit", () => {
  const segments = [saved("a", 7), saved("b", 2)];
  const filters = [ref("a"), page(1), page(2), page(3), page(4)];
  expect(filters.length).toBe(5);
  expect(expandedFilterCount(filters, segments)).toBe(11);
  expect(expandedFilterCount([...filters, ref("b")], segments)).toBe(13);
  // Not loaded yet (or unknown): one each; the server still rejects an over-limit request.
  expect(expandedFilterCount(filters, undefined)).toBe(5);
  expect(expandedFilterCount([ref("gone")], segments)).toBe(1);
});

test("adding a filter keeps the leading filters that fit and leaves room for the new one", () => {
  const segments = [saved("a", 8)];
  const filters = [ref("a"), page(1), page(2), page(3), page(4)];
  expect(fitFilterLimit(filters, segments)).toEqual([ref("a"), page(1), page(2), page(3)]);
  expect(expandedFilterCount([...fitFilterLimit(filters, segments), page(5)], segments)).toBe(12);
  expect(fitFilterLimit([page(1), page(2)], segments)).toEqual([page(1), page(2)]);
  const twelve = Array.from({ length: 12 }, (_, i) => page(i));
  expect(fitFilterLimit(twelve, undefined)).toEqual(twelve.slice(0, 11));
  // A segment that no longer fits is dropped with everything after it, as slice() dropped the tail.
  expect(fitFilterLimit([page(1), page(2), page(3), page(4), ref("a"), page(5)], segments)).toEqual([page(1), page(2), page(3), page(4)]);
});

test("replacing an applied segment with the current filters leaves only segment references in the URL", () => {
  const filters = [ref("other"), ref("a"), ...Array.from({ length: 7 }, (_, i) => page(i))];
  expect(filtersAfterSegmentUpdate(filters, "a", true)).toEqual([ref("a"), ref("other")]);
  // Unchanged when the stored filters were edited directly, or the segment is not applied.
  expect(filtersAfterSegmentUpdate(filters, "a", false)).toBeNull();
  expect(filtersAfterSegmentUpdate([page(1)], "a", true)).toBeNull();
  expect(applySegment(filters, saved("b", 1))).toEqual([ref("b"), ...filters.slice(2)]);
});
