import { dimensions, HttpError } from "@evumi/shared";
import { z } from "zod";

export const reportDimension = z.union([
  z.enum([...dimensions, "goal", "segment"]),
  z.string().startsWith("prop:").min(6).max(205),
]);
export const reportFilters = z.array(z.object({
  dimension: reportDimension,
  operator: z.enum(["is", "is_not", "contains", "does_not_contain", "is_set", "is_not_set"]),
  values: z.array(z.string().max(2000)).max(20),
})).max(12).describe("AND filters; values within a filter are alternatives. Analytics countries use ISO alpha-2, e.g. CN. Goal filters require saved IDs and operator is. A segment filter applies a saved segment from list_segments: {dimension:'segment',operator:'is',values:[segmentId]}; its filters count toward the 12-filter limit. Use [] for is_set/is_not_set.");
export const reportOptions = z.object({
  kind: z.enum(["pages", "events", "sessions", "realtime"]),
  search: z.string().max(500).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  offset: z.number().int().min(0).max(10000).optional(),
  sort: z.enum(["name", "visitors", "visits", "events", "pageviews", "bounceRate", "duration", "startedAt"]).optional(),
  direction: z.enum(["asc", "desc"]).optional(),
});
export const journeyQuery = z.object({
  direction: z.enum(["forward", "backward"]),
  path: z.array(z.object({ kind: z.enum(["page", "event"]), value: z.string().min(1).max(2000) })).max(7),
});
export function requireReportRange({ start, end }: { start: number; end: number }) {
  if (end <= start || end - start > 366 * 86400000)
    throw new HttpError(400, "Invalid date range: use [start, end) UTC milliseconds, at most 366 days");
}
