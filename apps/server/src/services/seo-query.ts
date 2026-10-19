import { z } from "zod";

export const seoQueryShape = {
  startDate: z.iso.date().describe("Inclusive date in America/Los_Angeles, YYYY-MM-DD."),
  endDate: z.iso.date().describe("Inclusive date in America/Los_Angeles, YYYY-MM-DD; at most 500 days after startDate."),
  dimension: z.enum(["query", "page", "country", "device", "searchAppearance"]).default("query"),
  type: z.enum(["web", "image", "video", "news", "discover", "googleNews"]).default("web"),
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().int().min(0).max(25000).default(0),
  search: z.string().max(300).default(""),
  filters: z.array(z.object({
    dimension: z.enum(["query", "page", "country", "device", "searchAppearance"]),
    operator: z.enum(["equals", "notEquals", "contains", "notContains", "includingRegex", "excludingRegex"]),
    expression: z.string().min(1).max(2000),
  })).max(12).default([]).describe("AND filters. SEO countries use ISO alpha-3 (e.g. CHN); devices are DESKTOP, MOBILE or TABLET. Regex uses RE2."),
};

export const seoQuerySchema = z.object(seoQueryShape).refine(
  ({ startDate, endDate }) => startDate <= endDate && Date.parse(endDate) - Date.parse(startDate) <= 500 * 86400000,
  { message: "Invalid SEO date range" },
);
