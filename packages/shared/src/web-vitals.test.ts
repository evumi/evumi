import { expect, test } from "bun:test";
import { WEB_VITALS_EVENT_NAME as trackerEvent, WEB_VITAL_NAMES, WEB_VITAL_THRESHOLDS as trackerThresholds, rateWebVital as trackerRating } from "../../tracker/src/vitals";
import {
  WEB_VITALS_EVENT_NAME, WEB_VITAL_THRESHOLDS, apiSpecification, canViewSection, coreWebVitals, defaultPublicSettings, rateWebVital,
  trackerFeatures, validPublicSettings, validWebVitalName, webVitalCardPaths, webVitalNames, type Site,
} from "./index";

test("the report and the tracker share one definition of thresholds, ratings and the event name", () => {
  expect(WEB_VITAL_THRESHOLDS).toBe(trackerThresholds);
  expect(rateWebVital).toBe(trackerRating);
  expect(WEB_VITALS_EVENT_NAME).toBe(trackerEvent);
  // Every metric the tracker sends has a place in the report, and nothing else does.
  expect([...webVitalNames].sort()).toEqual([...WEB_VITAL_NAMES].sort());
  expect(webVitalNames.slice(0, 3)).toEqual([...coreWebVitals]);
  expect(validWebVitalName("INP")).toBe("INP");
  expect(() => validWebVitalName("FID")).toThrow("Invalid Web Vitals metric");
});

test("Web Vitals is an opt-in public section: sites that were already public do not start publishing it", () => {
  expect(defaultPublicSettings().sections.vitals).toBe(false);
  const { vitals: _vitals, retention: _retention, ...before } = defaultPublicSettings().sections;
  // Settings stored before the section existed stay valid and keep it off.
  const stored = validPublicSettings({ hideName: false, hidePaths: false, label: "***", sections: before });
  expect(stored.sections.vitals).toBe(false);
  expect(stored.sections.sources).toBe(true);
  expect(() => validPublicSettings({ ...stored, sections: { ...stored.sections, vitals: "yes" } })).toThrow("Invalid public settings");
  const site: Site = { id: "s", teamId: "t", domain: "example.com", timezone: "UTC", createdAt: 0, publicAccess: true, publicSettings: stored };
  expect(canViewSection(site, "vitals")).toBe(false);
  expect(canViewSection({ ...site, publicSettings: { ...stored, sections: { ...stored.sections, vitals: true } } }, "vitals")).toBe(true);
  expect(canViewSection({ ...site, publicAccess: false }, "vitals")).toBe(true);
});

test("the hosted script option and the card endpoints are part of the published contracts", () => {
  expect(trackerFeatures.map((feature) => feature.id)).toContain("web-vitals");
  const spec = apiSpecification("0.0.0") as { paths: Record<string, any>; components: { schemas: Record<string, any> } };
  const reference = (path: string) => spec.paths[path].post.requestBody.content["application/json"].schema.$ref.split("/").at(-1) as string;
  const totals = spec.components.schemas[reference("/api/sites/{id}/reports/web-vitals")];
  expect(Object.keys(totals.properties).sort()).toEqual(["end", "filters", "interval", "start"]);
  expect(totals.required).toEqual(["start", "end"]);
  expect(totals.additionalProperties).toBe(false);
  // One fixed resource per ranking: the path names the dimension, so no body can select another.
  expect(webVitalCardPaths).toEqual({
    page: "/reports/web-vitals/pages", device: "/reports/web-vitals/devices", browser: "/reports/web-vitals/browsers", country: "/reports/web-vitals/countries",
  });
  for (const [dimension, path] of Object.entries(webVitalCardPaths)) {
    expect(spec.paths["/api/sites/{id}" + path].post.summary).toBe(`Web Vitals ${dimension} ranking`);
    expect(reference("/api/sites/{id}" + path)).toBe("DashboardWebVitalsRankingRequest");
  }
  const ranking = spec.components.schemas.DashboardWebVitalsRankingRequest;
  expect(Object.keys(ranking.properties).sort()).toEqual(["direction", "end", "filters", "limit", "metric", "offset", "search", "sort", "start"]);
  expect(ranking.properties.metric).toEqual({ enum: ["LCP", "INP", "CLS", "FCP", "TTFB"], default: "LCP" });
  expect(ranking.properties.sort.enum).toEqual(["p75", "samples"]);
  expect(spec.paths["/api/sites/{id}/reports/web-vitals"].post.description).toContain("fewer than minSamples (20)");
});
