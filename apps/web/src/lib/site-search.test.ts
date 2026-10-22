import { expect, test } from "bun:test";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, defaultStringifySearch } from "@tanstack/react-router";
import { compactSiteSearch, selectedReportProperty, validateSiteSearch } from "./site-search";
import { defaultPublicSettings, type Site } from "@evumi/shared";
import { reportRange } from "./report-range";

const validate = (s: Record<string, unknown>) => validateSiteSearch(s, ["general", "imports", "hostnames", "integrations"]);
const root = createRootRoute();
const route = createRoute({
  getParentRoute: () => root, path: "$domain", validateSearch: validate,
  search: { middlewares: [({ search, next }) => compactSiteSearch(next(search)) as typeof search] },
});
const router = createRouter({ routeTree: root.addChildren([route]), history: createMemoryHistory({ initialEntries: ["/demo.evumi.test"] }) });
const link = (search: Record<string, unknown>) => router.buildLocation({ to: "/$domain", params: { domain: "demo.evumi.test" }, search, _includeValidateSearch: true } as never);

test("bare site links default to today in the site's timezone without serializing defaults", () => {
  const state = validate({});
  expect(state.view).toBe("overview");
  expect(state.period).toBe("today");
  expect(link({}).href).toBe("/demo.evumi.test");
  expect(link(state).href).toBe("/demo.evumi.test");
  const now = Date.parse("2026-10-15T04:00:00Z");
  expect(reportRange({}, now, "Asia/Shanghai")).toEqual({ start: Date.parse("2026-10-14T16:00:00Z"), end: now, interval: "hour" });
  expect(reportRange(state, now, "America/New_York").start).toBe(now);
});

test("the reported legacy URL becomes bare and an explicit period wins over stale days", () => {
  expect(link({ view: "overview", days: 30, importSource: "csv", settingsTab: "general", period: "today" }).href).toBe("/demo.evumi.test");
  expect(link({ days: "7" }).href).toBe("/demo.evumi.test?period=7d");
  expect(link({ days: 30 }).href).toBe("/demo.evumi.test?period=28d");
  expect(link({ period: "today", days: 7 }).href).toBe("/demo.evumi.test");
});

test("non-default dates, comparisons and real filters survive share/reload; clearing restores the short URL", () => {
  const filters = JSON.stringify([{ dimension: "page", operator: "is", values: ["/中文 & product"] }]);
  const chosen = validate({ period: "custom", from: "2026-10-01", to: "2026-10-14", comparison: "custom", compareFrom: "2026-09-01", compareTo: "2026-09-14", filters, includeImported: false });
  const url = link(chosen);
  const restored = validate(router.options.parseSearch!(url.searchStr));
  expect(restored).toEqual(chosen);
  expect(link(restored).href).toBe(url.href);
  const cleared = { ...chosen, period: "today", comparison: undefined, filters: undefined, includeImported: undefined };
  expect(link(cleared).href).toBe("/demo.evumi.test");
});

test("navigation state is never serialized into report queries", () => {
  expect(link({ view: "settings", settingsTab: "general", importSource: "csv" }).href).toBe("/demo.evumi.test");
  expect(link({ view: "realtime" }).href).toBe("/demo.evumi.test");
  expect(link({ view: "overview", settingsTab: "imports", importSource: "ce", panel: "goals", property: "plan" }).href).toBe("/demo.evumi.test");
  expect(link({ panel: "properties", property: "plan" }).href).toBe("/demo.evumi.test?panel=properties&property=plan");
  expect(compactSiteSearch(validate({ period: "7d", filters: "[]", google: "denied" }), "settings")).toEqual({ google: "denied" });
});

test("invalid and empty values cannot create redirect loops or non-default filters", () => {
  for (const input of [{}, { view: "invalid", days: "x", period: "bad", filters: "[]" }, { filters: "bad json", settingsTab: "wrong", from: "stale", google: "wrong" }]) {
    const clean = compactSiteSearch(validate(input));
    expect(defaultStringifySearch(clean)).toBe("");
    expect(compactSiteSearch(validate(clean))).toEqual(clean);
  }
});

test("an explicit property loads before its menu keys without bypassing public visibility", () => {
  const member = { id: "site" } as Site;
  expect(selectedReportProperty(member, "plan", undefined)).toBe("plan");
  expect(selectedReportProperty(member, "plan", ["other"])).toBe("plan");
  expect(selectedReportProperty(member, undefined, undefined)).toBeUndefined();
  expect(selectedReportProperty(member, undefined, ["plan"])).toBe("plan");
  const settings = defaultPublicSettings();
  const hidden = { ...member, publicAccess: true, publicSettings: { ...settings, sections: { ...settings.sections, properties: false } } };
  expect(selectedReportProperty(hidden, "plan", ["plan"])).toBeUndefined();
});
