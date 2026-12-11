import { expect, mock, test } from "bun:test";

// The React Native package is not a dependency of this repository: the binding is tested against
// the same three APIs it reads at runtime.
const listeners = new Set<(state: string) => void>();
const native = {
  AppState: {
    currentState: "active" as string | null,
    addEventListener(_type: "change", listener: (state: string) => void) {
      listeners.add(listener);
      return { remove: () => { listeners.delete(listener); } };
    },
  },
  Platform: { OS: "ios", Version: "17.4" as string | number, isPad: false, constants: { osVersion: "17.4" } as Record<string, unknown> | null },
  Dimensions: { get: () => ({ width: 390, height: 844 }) },
};
mock.module("react-native", () => native);
const { createMobileTracker, trackReactNavigation } = await import("./react-native");

type Sent = { headers: Record<string, string>; body: any };
function collector() {
  const requests: Sent[] = [];
  const fetch = (async (_input: RequestInfo | URL, request?: RequestInit) => {
    requests.push({ headers: Object.fromEntries(new Headers(request?.headers).entries()), body: JSON.parse(String(request?.body)) });
    return new Response(null, { status: 202 });
  }) as unknown as typeof globalThis.fetch;
  return { requests, fetch };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 5));
const changeState = (state: string) => { native.AppState.currentState = state; for (const listener of [...listeners]) listener(state); };
let site = 0;
const domain = () => `app${++site}.example.com`;

test("iOS and Android name their OS, version and device class; other platforms keep the runtime's User-Agent", async () => {
  const cases: [Partial<typeof native.Platform>, { width: number; height: number }, string | undefined][] = [
    [{ OS: "ios", Version: "17.4", isPad: false, constants: { osVersion: "17.4.1" } }, { width: 390, height: 844 }, "EvumiApp/2.3.1 (iPhone; iOS 17.4.1; Mobile)"],
    [{ OS: "ios", Version: "18.0", isPad: true, constants: null }, { width: 820, height: 1180 }, "EvumiApp/2.3.1 (iPad; iOS 18.0; Tablet)"],
    [{ OS: "android", Version: 34, constants: { Release: "14" } }, { width: 412, height: 915 }, "EvumiApp/2.3.1 (Android 14; Mobile)"],
    // Only the API level is known; a smallest width of 600dp is a tablet.
    [{ OS: "android", Version: 35, constants: null }, { width: 1280, height: 800 }, "EvumiApp/2.3.1 (Android 15; Tablet)"],
    [{ OS: "web", Version: "", constants: null }, { width: 1280, height: 800 }, undefined],
  ];
  for (const [platform, screen, expected] of cases) {
    Object.assign(native.Platform, { isPad: false }, platform);
    native.Dimensions.get = () => screen;
    const { requests, fetch } = collector();
    const tracker = createMobileTracker({ domain: domain(), apiHost: "https://stats.example.com", appVersion: "2.3.1", fetch });
    void tracker.trackScreen("Home");
    await settle();
    expect(requests[0]!.headers["user-agent"]).toBe(expected as string);
    expect(requests[0]!.headers["content-type"]).toBe(expected ? "application/json" : "text/plain");
    tracker.destroy();
  }
  Object.assign(native.Platform, { OS: "ios", Version: "17.4", isPad: false, constants: { osVersion: "17.4" } });
});

test("an explicit deviceType or userAgent wins over detection", async () => {
  Object.assign(native.Platform, { OS: "android", Version: 34, constants: { Release: "14" } });
  const { requests, fetch } = collector();
  const tablet = createMobileTracker({ domain: domain(), apiHost: "https://stats.example.com", deviceType: "tablet", fetch });
  const custom = createMobileTracker({ domain: domain(), apiHost: "https://stats.example.com", userAgent: "EvumiApp/9 (Android 14; Mobile)", fetch });
  void tablet.trackScreen("Home");
  void custom.trackScreen("Home");
  await settle();
  expect(requests.map(request => request.headers["user-agent"])).toEqual(["EvumiApp (Android 14; Tablet)", "EvumiApp/9 (Android 14; Mobile)"]);
  tablet.destroy(); custom.destroy();
  Object.assign(native.Platform, { OS: "ios", Version: "17.4", isPad: false, constants: { osVersion: "17.4" } });
});

test("creating the tracker again with the same options reuses it; changed options replace it", () => {
  const { fetch } = collector(), site = domain();
  const before = listeners.size;
  const first = createMobileTracker({ domain: site, apiHost: "https://stats.example.com", fetch });
  const again = createMobileTracker({ domain: site, apiHost: "https://stats.example.com", fetch: collector().fetch });
  expect(again).toBe(first);
  expect(listeners.size).toBe(before + 1);
  const changed = createMobileTracker({ domain: site, apiHost: "https://stats.example.com", appVersion: "2.0", fetch });
  expect(changed).not.toBe(first);
  expect(first.isEnabled()).toBe(false);
  expect(listeners.size).toBe(before + 1);
  changed.destroy();
  expect(listeners.size).toBe(before);
});

test("AppState drives engagement: background and inactive stop the clock, active resumes it", async () => {
  native.AppState.currentState = "active";
  const { requests, fetch } = collector();
  const tracker = createMobileTracker({ domain: domain(), apiHost: "https://stats.example.com", fetch });
  void tracker.trackScreen("Home");
  await settle();
  changeState("inactive");
  changeState("background");
  await settle();
  expect(requests.map(request => request.body.n)).toEqual(["pageview", "engagement"]);
  expect(requests[1]!.body.e).toBeGreaterThan(0);
  expect(requests[1]!.body.e).toBeLessThan(2000);
  changeState("active");
  await settle();
  expect(requests).toHaveLength(2);
  tracker.destroy();
});

test("React Navigation routes are reported by name, once per screen instance, without their parameters", async () => {
  const { requests, fetch } = collector();
  const tracker = createMobileTracker({ domain: domain(), apiHost: "https://stats.example.com", fetch });
  let route: { name: string; key?: string; params?: unknown } | undefined;
  const screens = trackReactNavigation(tracker, { getCurrentRoute: () => route }, { props: current => current.name === "Profile" ? { section: "public" } : undefined });
  screens.onReady();
  route = { name: "Home", key: "Home-1" };
  screens.onReady();
  screens.onStateChange();
  route = { name: "Profile", key: "Profile-1", params: { userId: "123", token: "secret" } };
  screens.onStateChange();
  // The same route with changed params is the same screen; a pushed copy is a new one.
  route = { name: "Profile", key: "Profile-1", params: { userId: "123", tab: "posts" } };
  screens.onStateChange();
  route = { name: "Profile", key: "Profile-2", params: { userId: "456" } };
  screens.onStateChange();
  await settle();
  const pageviews = requests.filter(request => request.body.n === "pageview");
  expect(pageviews.map(request => request.body.u)).toEqual(["app://" + requests[0]!.body.d + "/Home", "app://" + requests[0]!.body.d + "/Profile", "app://" + requests[0]!.body.d + "/Profile"]);
  expect(pageviews[1]!.body.p).toEqual({ section: "public" });
  expect(JSON.stringify(requests)).not.toContain("secret");
  // Only what a route could leak into: receipts carry random IDs and timestamps that may contain any digits.
  expect(JSON.stringify(requests.map(request => [request.body.u, request.body.p]))).not.toContain("123");

  // A mapper can rename or skip routes; a throwing navigation source never reaches the app.
  const mapped = trackReactNavigation(tracker, { getCurrentRoute: () => route }, { screen: current => current.name === "Modal" ? null : `/users/${(current.params as { userId: string }).userId}` });
  route = { name: "Modal", key: "Modal-1" };
  mapped.onStateChange();
  await settle();
  expect(requests.filter(request => request.body.n === "pageview")).toHaveLength(3);
  expect(() => trackReactNavigation(tracker, { getCurrentRoute: () => { throw new Error("not ready"); } }).onReady()).not.toThrow();
  tracker.destroy();
});
