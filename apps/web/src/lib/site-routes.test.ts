import { expect, test } from "bun:test";
import { createMemoryHistory, createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { canonicalSiteLocation, isPublicSiteShareId, reportViews, settingSections, siteRouteOptions } from "./site-routes";
import { validateSiteSearch } from "./site-search";

const validate = (s: Record<string, unknown>) => validateSiteSearch(s, settingSections);
function makeRouter(url: string) {
  const root = createRootRoute();
  const children = ["$domain", "$domain/$view", "$domain/settings/$section", "$domain/settings/imports/$source", "share/$publicSiteId", "share/$publicSiteId/$view"].map(path => createRoute({ getParentRoute: () => root, path, ...siteRouteOptions }));
  return createRouter({ routeTree: root.addChildren(children), history: createMemoryHistory({ initialEntries: [url] }), isServer: false, origin: "http://localhost" });
}

test("all legacy view links redirect to real routes and replace history", async () => {
  for (const view of reportViews) {
    const router = makeRouter(`/demo.evumi.test?view=${view}&period=7d`);
    await router.load();
    expect(router.state.location.href).toBe(`/demo.evumi.test/${view}?period=7d`);
    expect(router.history.length).toBe(1);
    expect(router.state.matches.at(-1)?.status).toBe("success");
  }
});

test("settings and imports migrate without leaking report filters; paths win over legacy queries", async () => {
  for (const section of settingSections) {
    const router = makeRouter(`/demo.evumi.test?view=settings&settingsTab=${section}&period=7d`);
    await router.load();
    expect(router.state.location.href).toBe(`/demo.evumi.test/settings/${section}`);
  }
  const router = makeRouter("/demo.evumi.test?view=settings&settingsTab=imports&importSource=ga4");
  await router.load();
  expect(router.state.location.href).toBe("/demo.evumi.test/settings/imports/ga4");
  const umami = makeRouter("/demo.evumi.test?view=settings&settingsTab=imports&importSource=umami");
  await umami.load();
  expect(umami.state.location.href).toBe("/demo.evumi.test/settings/imports/umami");
  expect(canonicalSiteLocation("/demo.evumi.test/realtime", validate({ view: "settings", settingsTab: "ai" }))?.href).toBe("/demo.evumi.test/realtime");
  expect(canonicalSiteLocation("/demo.evumi.test/settings/ai", validate({ view: "realtime", settingsTab: "general" }))?.href).toBe("/demo.evumi.test/settings/ai");
});

test("direct deep links, defaults, OAuth errors and invalid routes", async () => {
  for (const path of ["/seo?google=denied", "/settings/integrations?google=denied", "/settings/ai", "/pages?period=7d", "/settings/imports/ce", "/settings/imports/umami"]) {
    const router = makeRouter(`/demo.evumi.test${path}`);
    await router.load();
    expect(router.state.location.href).toBe(`/demo.evumi.test${path}`);
    expect(router.state.matches.at(-1)?.status).toBe("success");
  }
  for (const path of ["/settings", "/settings/imports/csv"]) {
    const router = makeRouter(`/demo.evumi.test${path}`);
    await router.load();
    expect(router.state.location.href).toBe(`/demo.evumi.test/settings/${path.endsWith("csv") ? "imports" : "general"}`);
  }
  for (const path of ["/missing", "/settings/missing", "/settings/imports/missing", "/settings/ai/ga4"]) {
    expect(canonicalSiteLocation(`/demo.evumi.test${path}`, validate({}))).toBeNull();
  }
});

test("report query changes keep the current path and browser history restores the page", async () => {
  const router = makeRouter("/demo.evumi.test/realtime");
  await router.load();
  const filters = JSON.stringify([{ dimension: "country", operator: "is", values: ["US"] }]);
  await router.navigate({ search: () => ({ filters }) } as never);
  expect(router.state.location.pathname).toBe("/demo.evumi.test/realtime");
  expect(router.state.location.search.filters).toBe(filters);
  await router.navigate({ to: "/$domain/$view", params: { domain: "demo.evumi.test", view: "pages" }, search: { period: "7d" } } as never);
  expect(router.state.location.href).toBe("/demo.evumi.test/pages?period=7d");
  router.history.back();
  await router.load();
  expect(router.state.location.pathname).toBe("/demo.evumi.test/realtime");
  expect(router.state.location.search.filters).toBe(filters);
});

test("SSR canonicalization retains the legacy destination until the route redirect runs", () => {
  const router = makeRouter("/demo.evumi.test?view=settings&settingsTab=ai");
  const beforeLoad = router.buildLocation({ to: "/demo.evumi.test", search: { view: "settings", settingsTab: "ai" }, _includeValidateSearch: true } as never);
  expect(validate(beforeLoad.search).view).toBe("settings");
  expect(validate(beforeLoad.search).settingsTab).toBe("ai");
  expect(canonicalSiteLocation(beforeLoad.pathname, validate(beforeLoad.search))?.href).toBe("/demo.evumi.test/settings/ai");
});

test("short share routes retain filters and report navigation without admitting settings", async () => {
  for (const suffix of ["", "/pages?period=7d", "/events", "/realtime"]) {
    const router = makeRouter("/share/abc123" + suffix);
    await router.load();
    expect(router.state.location.href).toBe("/share/abc123" + suffix);
    expect(router.state.matches.at(-1)?.status).toBe("success");
  }
  expect(canonicalSiteLocation("/share/abc123", validate({view:"pages",period:"7d"}))?.href).toBe("/share/abc123/pages?period=7d");
  for (const path of ["/share/abc123/settings/general", "/share/invalid", "/share/abc123/missing"])
    expect(canonicalSiteLocation(path,validate({}))).toBeNull();
  expect(canonicalSiteLocation("/share/abc123",validate({view:"settings"}))).toBeNull();
});

test("isPublicSiteShareId distinguishes 6-char public site slugs from 12-char named share links and preserves compact embed params", async () => {
  expect(isPublicSiteShareId("v050cc")).toBe(true);
  expect(isPublicSiteShareId("abc123")).toBe(true);
  for (const id of ["", "abc12", "abc1234", "abcdefghijkl", "ABC123", "share-123456"]) {
    expect(isPublicSiteShareId(id)).toBe(false);
  }
  const router = makeRouter("/share/v050cc");
  await router.load();
  await router.navigate({ to: "/share/$publicSiteId", params: { publicSiteId: "v050cc" }, search: {} as never });
  expect(router.state.location.href).toBe("/share/v050cc");
  await router.navigate({ to: "/share/$publicSiteId", params: { publicSiteId: "v050cc" }, search: { period: "28d", embed: true, theme: "dark" } as never });
  expect(router.state.location.href).toBe("/share/v050cc?period=28d&embed=true&theme=dark");
  expect(router.state.location.search).toMatchObject({ period: "28d", embed: true, theme: "dark" });

  // SSR canonicalization of ?embed=true&theme=system on a 12-char named share link must not rewrite embed=true into embed=%22true%22.
  const ssrRoot = createRootRoute();
  const ssrShare = createRoute({
    getParentRoute: () => ssrRoot,
    path: "share/$publicSiteId",
    validateSearch: validate,
    search: siteRouteOptions.search,
  });
  const ssrRouter = createRouter({
    routeTree: ssrRoot.addChildren([ssrShare]),
    history: createMemoryHistory({ initialEntries: ["/share/titdrfupy0px?embed=true&theme=system"] }),
    isServer: true,
    origin: "http://localhost",
  });
  await ssrRouter.load();
  const canonical = ssrRouter.buildLocation({
    to: "/share/$publicSiteId",
    params: { publicSiteId: "titdrfupy0px" },
    search: ssrRouter.state.location.search as never,
    _includeValidateSearch: true,
  } as never);
  expect(canonical.href).toBe("/share/titdrfupy0px?embed=true&theme=system");
});
