import { describe, expect, test } from "bun:test";
import ts from "typescript";
import { WEB_VITAL_THRESHOLDS, defaultPublicSettings, hourBuckets, type Site, type WebVitalsReport } from "@evumi/shared";
import { trackingGuide, type Framework } from "../features/settings/tracking-guide";
import { selfTrackingPath } from "./self-tracking";
import { canonicalSiteLocation } from "./site-routes";
import { compactSiteSearch, validateSiteSearch } from "./site-search";
import { coreWebVitalsAssessment, filtersSelectOtherEvents, formatVital, overallPerformanceScore, ratingShares, samplesMissing, vitalAxisFloor, vitalDimensionsFor, vitalOrder, vitalScore, vitalTrend } from "./web-vitals";

const HOUR = 3_600_000;

describe("formatVital", () => {
  test("times read as milliseconds below one second and as seconds above, at the report's three digits", () => {
    expect(formatVital("LCP", 0)).toBe("0 ms");
    expect(formatVital("INP", 96)).toBe("96 ms");
    expect(formatVital("TTFB", 999)).toBe("999 ms");
    expect(formatVital("LCP", 1000)).toBe("1 s");
    expect(formatVital("LCP", 2510)).toBe("2.51 s");
    expect(formatVital("FCP", 12400)).toBe("12.4 s");
    expect(formatVital("LCP", 124000)).toBe("124 s");
  });
  test("CLS is a bare number and a missing percentile is a dash, never zero", () => {
    expect(formatVital("CLS", 0)).toBe("0");
    expect(formatVital("CLS", 0.0942)).toBe("0.0942");
    expect(formatVital("CLS", 0.124)).toBe("0.124");
    expect(formatVital("CLS", 0.1)).toBe("0.1");
    expect(formatVital("CLS", null)).toBe("—");
    expect(formatVital("LCP", undefined)).toBe("—");
    expect(formatVital("LCP", Number.NaN)).toBe("—");
  });
  test("the chart axis reaches each metric's good threshold from the shared definition", () => {
    expect(vitalAxisFloor("LCP")).toBe(WEB_VITAL_THRESHOLDS.LCP[0]);
    expect(vitalAxisFloor("CLS")).toBe(0.1);
  });
});

describe("ratingShares", () => {
  const stat = (good: number, needsImprovement: number, poor: number) => ({ samples: good + needsImprovement + poor, good, needsImprovement, poor });
  test("percentages keep one decimal and always add up to 100", () => {
    expect(ratingShares(stat(72, 18, 10))).toEqual({ good: 72, needsImprovement: 18, poor: 10 });
    // 1/3 each: the remainder goes to the first of the equal parts instead of vanishing.
    expect(ratingShares(stat(1, 1, 1))).toEqual({ good: 33.4, needsImprovement: 33.3, poor: 33.3 });
    expect(ratingShares(stat(2, 1, 0))).toEqual({ good: 66.7, needsImprovement: 33.3, poor: 0 });
    // A few poor loads among many stay visible instead of rounding to "100% good".
    expect(ratingShares(stat(995, 3, 2))).toEqual({ good: 99.5, needsImprovement: 0.3, poor: 0.2 });
    for (const [good, needsImprovement, poor] of [[7, 5, 3], [1, 0, 2], [123, 456, 789], [1, 1, 998], [19, 1, 0]] as const) {
      const shares = ratingShares(stat(good, needsImprovement, poor))!;
      expect(Math.round((shares.good + shares.needsImprovement + shares.poor) * 10)).toBe(1000);
    }
  });
  test("no samples give no distribution", () => {
    expect(ratingShares(stat(0, 0, 0))).toBeNull();
  });
});

describe("vitalTrend", () => {
  const range = { start: Date.UTC(2026, 2, 1), end: Date.UTC(2026, 2, 5), interval: "day" as const };
  const series: WebVitalsReport["series"] = [
    { date: "2026-03-01", metrics: { LCP: { p75: 2100, samples: 40 }, CLS: { p75: 0.05, samples: 40 } } },
    { date: "2026-03-03", metrics: { LCP: { p75: null, samples: 7 } } },
    { date: "2026-03-04", metrics: { LCP: { p75: 2600, samples: 25 } } },
  ];
  test("every bucket of the range is present; days without enough samples are gaps, not zeros", () => {
    const points = vitalTrend("LCP", "UTC", { series, range });
    expect(points.map((p) => [p.date, p.visitors, p.samples])).toEqual([
      ["2026-03-01", 2100, 40], ["2026-03-02", null, 0], ["2026-03-03", null, 7], ["2026-03-04", 2600, 25],
    ]);
    expect(points.every((p) => p.comparison === null && p.pageviews === null && p.bounceRate === null)).toBe(true);
    // A metric that was only measured on one day keeps the same grid.
    expect(vitalTrend("CLS", "UTC", { series, range }).map((p) => p.visitors)).toEqual([0.05, null, null, null]);
    expect(vitalTrend("INP", "UTC", { series, range }).map((p) => p.visitors)).toEqual([null, null, null, null]);
  });
  test("the comparison period is aligned by position, like the overview chart", () => {
    const before = {
      range: { start: Date.UTC(2026, 1, 25), end: Date.UTC(2026, 2, 1), interval: "day" as const },
      series: [
        { date: "2026-02-25", metrics: { LCP: { p75: 3000, samples: 30 } } },
        { date: "2026-02-28", metrics: { LCP: { p75: 2800, samples: 30 } } },
      ],
    };
    expect(vitalTrend("LCP", "UTC", { series, range }, before).map((p) => p.comparison)).toEqual([3000, null, null, 2800]);
  });
  test("hourly buckets use the server's start instants across a clock change", () => {
    const start = Date.UTC(2026, 2, 8, 5), end = start + 4 * HOUR, timezone = "America/New_York";
    const buckets = hourBuckets(start, end, timezone);
    const points = vitalTrend("INP", timezone, {
      range: { start, end, interval: "hour" },
      series: [{ date: String(buckets[2]), metrics: { INP: { p75: 450, samples: 20 } } }],
    });
    expect(points.map((p) => p.date)).toEqual(buckets.map(String));
    expect(points.map((p) => p.visitors)).toEqual([null, null, 450, null]);
  });
});

describe("rankings and filters", () => {
  const member: Site = { id: "s", teamId: "t", domain: "example.com", timezone: "UTC", createdAt: 0 };
  const shared = (changes: Partial<ReturnType<typeof defaultPublicSettings>> = {}, sections: Record<string, boolean> = {}): Site => {
    const base = defaultPublicSettings();
    return { ...member, publicAccess: true, publicSettings: { ...base, ...changes, sections: { ...base.sections, vitals: true, ...sections } } };
  };
  test("members rank by every dimension; a public page offers only what its settings publish", () => {
    expect(vitalDimensionsFor(member)).toEqual(["page", "device", "browser", "country"]);
    expect(vitalDimensionsFor(shared())).toEqual(["page", "device", "browser", "country"]);
    expect(vitalDimensionsFor(shared({ hidePaths: true }))).toEqual(["device", "browser", "country"]);
    expect(vitalDimensionsFor(shared({}, { devices: false }))).toEqual(["page", "country"]);
    expect(vitalDimensionsFor(shared({ hidePaths: true }, { devices: false, geography: false }))).toEqual([]);
  });
  test("goal and event filters are recognised as selecting other events", () => {
    expect(filtersSelectOtherEvents([])).toBe(false);
    expect(filtersSelectOtherEvents([{ dimension: "device", operator: "is", values: ["Mobile"] }, { dimension: "segment", operator: "is", values: ["seg"] }])).toBe(false);
    expect(filtersSelectOtherEvents([{ dimension: "goal", operator: "is", values: ["g1"] }])).toBe(true);
    expect(filtersSelectOtherEvents([{ dimension: "page", operator: "is", values: ["/"] }, { dimension: "event", operator: "is", values: ["Signup"] }])).toBe(true);
  });
  test("table sorting maps to the server's order and defaults to the slowest p75 first", () => {
    expect(vitalOrder([])).toEqual({ sort: "p75", direction: "desc" });
    expect(vitalOrder([{ id: "p75", desc: false }])).toEqual({ sort: "p75", direction: "asc" });
    expect(vitalOrder([{ id: "samples", desc: true }])).toEqual({ sort: "samples", direction: "desc" });
    expect(vitalOrder([{ id: "samples", desc: false }])).toEqual({ sort: "samples", direction: "asc" });
    // Columns that cannot be sorted never reach the server as an order.
    expect(vitalOrder([{ id: "name; DROP", desc: true }])).toEqual({ sort: "p75", direction: "desc" });
  });
  test("a percentile needs the stated minimum", () => {
    expect(samplesMissing(0, 20)).toBe(20);
    expect(samplesMissing(19, 20)).toBe(1);
    expect(samplesMissing(20, 20)).toBe(0);
    expect(samplesMissing(5000, 20)).toBe(0);
  });
  test("performance score and CWV assessment reflect real thresholds and partial measurements", () => {
    expect(vitalScore("LCP", 2500)).toBe(90);
    expect(vitalScore("LCP", 4000)).toBe(50);
    expect(vitalScore("LCP", null)).toBeNull();
    const metrics = [
      { metric: "LCP" as const, samples: 40, p75: 2500, rating: "good" as const, good: 30, needsImprovement: 8, poor: 2 },
      { metric: "INP" as const, samples: 40, p75: 100, rating: "good" as const, good: 38, needsImprovement: 2, poor: 0 },
      { metric: "CLS" as const, samples: 40, p75: 0.05, rating: "good" as const, good: 39, needsImprovement: 1, poor: 0 },
      { metric: "FCP" as const, samples: 10, p75: null, rating: null, good: 10, needsImprovement: 0, poor: 0 },
      { metric: "TTFB" as const, samples: 0, p75: null, rating: null, good: 0, needsImprovement: 0, poor: 0 },
    ];
    expect(coreWebVitalsAssessment(metrics)).toEqual({ passed: 3, measured: 3, total: 3, status: "good" });
    expect(overallPerformanceScore(metrics)?.rating).toBe("good");
    // Unmeasured INP alongside good LCP/CLS stays "collecting", not amber "needs-improvement".
    const partial = metrics.map((item) => (item.metric === "INP" ? { ...item, samples: 12, p75: null, rating: null } : item));
    expect(coreWebVitalsAssessment(partial)).toEqual({ passed: 2, measured: 2, total: 3, status: "collecting" });
  });
});

describe("the view's routes", () => {
  test("the view has its own path, keeps dates, filters and comparison, and a route template without site names", () => {
    const search = validateSiteSearch({ period: "28d", comparison: "previous_period", filters: JSON.stringify([{ dimension: "device", operator: "is", values: ["Mobile"] }]) }, []);
    const location = canonicalSiteLocation("/example.com/vitals", search)!;
    expect(location.pathname).toBe("/example.com/vitals");
    expect(location.search).toEqual({ period: "28d", comparison: "previous_period", filters: search.filters });
    expect(canonicalSiteLocation("/share/abc123/vitals", search)!.pathname).toBe("/share/abc123/vitals");
    // Old ?view= links move into the path.
    expect(canonicalSiteLocation("/example.com", validateSiteSearch({ view: "vitals" }, []))!.pathname).toBe("/example.com/vitals");
    expect(compactSiteSearch({ ...search, panel: "funnels" }, "vitals")).toEqual({ period: "28d", comparison: "previous_period", filters: search.filters });
    expect(selfTrackingPath("/customer-domain.example/vitals")).toBe("/:domain/vitals");
    expect(selfTrackingPath("/share/abc123/vitals")).toBe("/share/:publicSiteId/vitals");
    expect(selfTrackingPath("/customer-domain.example/web-vitals")).toBeNull();
  });
});

describe("installation guide", () => {
  const options = { domain: "site.test", origin: "https://stats.test" };
  test("the hosted script enables web-vitals and js-errors via data attributes without changing the script filename", () => {
    const htmlBoth = trackingGuide("html", { ...options, features: ["web-vitals", "js-errors", "outbound-links"] })[0]!.code;
    expect(htmlBoth).toContain("data-web-vitals");
    expect(htmlBoth).toContain("data-js-errors");
    expect(htmlBoth).toContain('src="https://stats.test/js/script.outbound-links.js"');
    const htmlOnlyData = trackingGuide("html", { ...options, features: ["web-vitals", "js-errors"] })[0]!.code;
    expect(htmlOnlyData).toContain("data-web-vitals");
    expect(htmlOnlyData).toContain("data-js-errors");
    expect(htmlOnlyData).toContain('src="https://stats.test/js/script.js"');
    const plausibleCode = trackingGuide("plausible", { ...options, features: ["web-vitals", "js-errors"] })[0]!.code;
    expect(plausibleCode).toContain('data-api="https://stats.test/api/event"');
    expect(plausibleCode).toContain("data-web-vitals");
    expect(plausibleCode).toContain("data-js-errors");
    expect(plausibleCode).toContain('src="https://stats.test/js/script.js"');
    const plain = trackingGuide("html", { ...options, features: [] })[0]!.code;
    expect(plain).toContain("/js/script.js");
    expect(plain).not.toContain("data-web-vitals");
    expect(plain).not.toContain("data-js-errors");
  });
  test("SDK guides configure webVitals and errors inside createTracker without duplicating analytics or routePatterns", () => {
    for (const framework of ["javascript", "react", "nextjs", "tanstack", "vue", "electron"] as Framework[]) {
      const steps = trackingGuide(framework, { ...options, features: ["web-vitals", "js-errors"] });
      const initStep = steps[1]!;
      expect(initStep.code).toContain("webVitals: true,");
      expect(initStep.code).toContain("errors: { auto: true },");
      expect(steps.filter((s) => s.code.includes("export const analytics")).length).toBe(1);
      expect(steps.some((s) => s.code.includes("from '@evumi/tracker/vitals'"))).toBe(false);
      for (const step of steps) {
        if (step.filename?.endsWith(".ts") || step.filename?.endsWith(".tsx")) {
          expect(ts.transpileModule(step.code, { fileName: step.filename.endsWith(".tsx") ? "guide.tsx" : "guide.ts", compilerOptions: { jsx: ts.JsxEmit.ReactJSX }, reportDiagnostics: true }).diagnostics ?? []).toEqual([]);
        }
      }
      const offSteps = trackingGuide(framework, { ...options, features: [] });
      expect(offSteps[1]!.code).not.toContain("webVitals");
      expect(offSteps[1]!.code).not.toContain("errors:");
    }
    expect(trackingGuide("react-native", { ...options, features: ["web-vitals", "js-errors"] }).some((s) => s.code.includes("webVitals"))).toBe(false);
  });
});
