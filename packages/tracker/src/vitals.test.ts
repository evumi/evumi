import { expect, test } from "bun:test";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";
import { captureWebVitals, rateWebVital } from "./vitals";

async function browserFixture(
  initialEntries: { navigation?: any[]; paint?: any[] } = {},
  opts: { initialVisibility?: "visible" | "hidden"; initialPath?: string; interactionCount?: number } = {},
) {
  const output = await build({
    entryPoints: [import.meta.dir + "/vitals.ts"],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "vitals",
  });
  const docListeners: Record<string, { fn: (e?: any) => void; capture: boolean }[]> = {};
  const winListeners: Record<string, { fn: (e?: any) => void; capture: boolean }[]> = {};
  const observers: { type: string; cb: (list: { getEntries: () => any[] }) => void; disconnected: boolean; queued: any[] }[] = [];

  class FakePerformanceObserver {
    private record: (typeof observers)[number];
    constructor(cb: (list: { getEntries: () => any[] }) => void) {
      this.record = { type: "", cb, disconnected: false, queued: [] };
    }
    observe(options: { type: string }) {
      this.record.type = options.type;
      observers.push(this.record);
    }
    takeRecords() {
      const items = this.record.queued.splice(0);
      return items;
    }
    disconnect() {
      this.record.disconnected = true;
    }
  }

  const isCapture = (options: any) => (typeof options === "boolean" ? options : Boolean(options?.capture));
  const document: any = {
    visibilityState: opts.initialVisibility ?? "visible",
    addEventListener(type: string, fn: (e?: any) => void, options?: any) {
      (docListeners[type] ??= []).push({ fn, capture: isCapture(options) });
    },
    removeEventListener(type: string, fn: (e?: any) => void, options?: any) {
      const cap = isCapture(options);
      docListeners[type] = (docListeners[type] ?? []).filter(l => !(l.fn === fn && l.capture === cap));
    },
  };
  const windowObj: any = {
    location: { pathname: opts.initialPath ?? "/pricing" },
    addEventListener(type: string, fn: (e?: any) => void, options?: any) {
      (winListeners[type] ??= []).push({ fn, capture: isCapture(options) });
    },
    removeEventListener(type: string, fn: (e?: any) => void, options?: any) {
      const cap = isCapture(options);
      winListeners[type] = (winListeners[type] ?? []).filter(l => !(l.fn === fn && l.capture === cap));
    },
  };
  const perf: any = {
    getEntriesByType(type: string) {
      if (type === "navigation") return initialEntries.navigation ?? [];
      if (type === "paint") return initialEntries.paint ?? [];
      return [];
    },
  };
  if (opts.interactionCount !== undefined) {
    perf.interactionCount = opts.interactionCount;
  }
  const context: any = {
    window: windowObj,
    document,
    location: windowObj.location,
    PerformanceObserver: FakePerformanceObserver,
    performance: perf,
  };
  runInNewContext(output.outputFiles[0]!.text, context);
  const tracked: { name: string; options: any }[] = [];
  const tracker = {
    async track(name: string, options?: any) {
      tracked.push({ name, options });
      return { status: "sent" as const, httpStatus: 202 };
    },
  };
  return {
    capture: (captureOpts?: any) => context.vitals.captureWebVitals(tracker, captureOpts),
    tracked,
    observers,
    docListeners,
    winListeners,
    performance: perf,
    setPath(pathname: string) {
      windowObj.location.pathname = pathname;
    },
    emitEntries(type: string, entries: any[]) {
      for (const obs of observers) {
        if (!obs.disconnected && obs.type === type) {
          obs.cb({ getEntries: () => entries });
        }
      }
    },
    show() {
      document.visibilityState = "visible";
      for (const l of docListeners.visibilitychange ?? []) l.fn({});
    },
    hide(timeStamp?: number) {
      document.visibilityState = "hidden";
      const event = timeStamp !== undefined ? { timeStamp } : undefined;
      for (const l of docListeners.visibilitychange ?? []) l.fn(event);
    },
    pagehide() {
      for (const l of winListeners.pagehide ?? []) l.fn({});
    },
  };
}

test("SSR is a safe no-op returning a cleanup function", () => {
  const calls: string[] = [];
  const cleanup = captureWebVitals({
    track: async (name) => {
      calls.push(name);
      return { status: "skipped" };
    },
  });
  expect(typeof cleanup).toBe("function");
  cleanup();
  expect(calls).toHaveLength(0);
});

test("rateWebVital classifies all five metrics using Core Web Vitals thresholds", () => {
  expect(rateWebVital("LCP", 2500)).toBe("good");
  expect(rateWebVital("LCP", 3200)).toBe("needs-improvement");
  expect(rateWebVital("LCP", 4100)).toBe("poor");
  expect(rateWebVital("CLS", 0.08)).toBe("good");
  expect(rateWebVital("CLS", 0.15)).toBe("needs-improvement");
  expect(rateWebVital("CLS", 0.3)).toBe("poor");
  expect(rateWebVital("INP", 180)).toBe("good");
  expect(rateWebVital("INP", 350)).toBe("needs-improvement");
  expect(rateWebVital("INP", 520)).toBe("poor");
  expect(rateWebVital("TTFB", 800)).toBe("good");
  expect(rateWebVital("TTFB", 1200)).toBe("needs-improvement");
  expect(rateWebVital("TTFB", 2000)).toBe("poor");
  expect(rateWebVital("FCP", 1800)).toBe("good");
  expect(rateWebVital("FCP", 2500)).toBe("needs-improvement");
  expect(rateWebVital("FCP", 3500)).toBe("poor");
});

test("captures LCP, CLS session windows, INP, TTFB and FCP and flushes once on visibilitychange/pagehide", async () => {
  const f = await browserFixture({
    navigation: [{ entryType: "navigation", responseStart: 420.4, activationStart: 20 }],
    paint: [{ entryType: "paint", name: "first-contentful-paint", startTime: 1120.2 }],
  });
  const cleanup = f.capture();

  f.emitEntries("largest-contentful-paint", [
    { entryType: "largest-contentful-paint", startTime: 1800 },
    { entryType: "largest-contentful-paint", startTime: 2740.6 },
  ]);
  // Session window 1: 0.04 + 0.08 = 0.12; ignore hadRecentInput; session window 2 after >1s gap: 0.05.
  f.emitEntries("layout-shift", [
    { entryType: "layout-shift", value: 0.04, startTime: 100, hadRecentInput: false },
    { entryType: "layout-shift", value: 0.08, startTime: 500, hadRecentInput: false },
    { entryType: "layout-shift", value: 0.5, startTime: 600, hadRecentInput: true },
    { entryType: "layout-shift", value: 0.05, startTime: 2500, hadRecentInput: false },
  ]);
  f.emitEntries("event", [
    { entryType: "event", interactionId: 1, duration: 80 },
    { entryType: "event", interactionId: 1, duration: 140 },
    { entryType: "event", interactionId: 2, duration: 540 },
    { entryType: "event", interactionId: 0, duration: 999 },
  ]);

  expect(f.tracked).toHaveLength(0);
  f.hide();
  // Subsequent pagehide must not duplicate already-reported metrics.
  f.pagehide();

  const byMetric = Object.fromEntries(f.tracked.map((e) => [e.options.props.metric, e]));
  expect(Object.keys(byMetric).sort()).toEqual(["CLS", "FCP", "INP", "LCP", "TTFB"]);
  for (const entry of f.tracked) {
    expect(entry.name).toBe("Web Vitals");
    expect(entry.options.interactive).toBe(false);
    expect(entry.options.props.path).toBe("/pricing");
  }
  expect(byMetric.TTFB.options.props).toEqual({ metric: "TTFB", value: 400, rating: "good", path: "/pricing" });
  expect(byMetric.FCP.options.props).toEqual({ metric: "FCP", value: 1100, rating: "good", path: "/pricing" });
  expect(byMetric.LCP.options.props).toEqual({ metric: "LCP", value: 2721, rating: "needs-improvement", path: "/pricing" });
  expect(byMetric.CLS.options.props).toEqual({ metric: "CLS", value: 0.12, rating: "needs-improvement", path: "/pricing" });
  expect(byMetric.INP.options.props).toEqual({ metric: "INP", value: 540, rating: "poor", path: "/pricing" });

  cleanup();
  expect(f.observers.every((o) => o.disconnected)).toBe(true);
});

test("attributes load vitals to initialPath, INP to interaction path, registers capture listeners, and reports CLS=0 when visible", async () => {
  const f = await browserFixture(
    {
      navigation: [{ entryType: "navigation", responseStart: 300 }],
      paint: [{ entryType: "paint", name: "first-contentful-paint", startTime: 900 }],
    },
    { initialPath: "/home" },
  );
  const cleanup = f.capture();

  // Capture phase ensures vitals enqueue before transport bubble-phase unload flush.
  expect(f.docListeners.visibilitychange?.every((l) => l.capture)).toBe(true);
  expect(f.winListeners.pagehide?.every((l) => l.capture)).toBe(true);

  f.emitEntries("largest-contentful-paint", [{ entryType: "largest-contentful-paint", startTime: 1500 }]);
  // SPA navigation to /settings before user interacts.
  f.setPath("/settings");
  f.emitEntries("first-input", [{ entryType: "first-input", interactionId: 1, duration: 24 }]);
  // Navigate again to /profile before hiding the tab.
  f.setPath("/profile");
  f.hide(2000);

  const byMetric = Object.fromEntries(f.tracked.map((e) => [e.options.props.metric, e.options.props]));
  expect(byMetric.TTFB).toEqual({ metric: "TTFB", value: 300, rating: "good", path: "/home" });
  expect(byMetric.FCP).toEqual({ metric: "FCP", value: 900, rating: "good", path: "/home" });
  expect(byMetric.LCP).toEqual({ metric: "LCP", value: 1500, rating: "good", path: "/home" });
  expect(byMetric.CLS).toEqual({ metric: "CLS", value: 0, rating: "good", path: "/home" });
  expect(byMetric.INP).toEqual({ metric: "INP", value: 24, rating: "good", path: "/settings" });

  cleanup();
});

test("ignores FCP/LCP after firstHiddenTime and skips background-opened tab CLS=0", async () => {
  // Background-opened tab: visibilityState === 'hidden' at init.
  const bg = await browserFixture(
    {
      navigation: [{ entryType: "navigation", responseStart: 250 }],
      paint: [{ entryType: "paint", name: "first-contentful-paint", startTime: 800 }],
    },
    { initialVisibility: "hidden" },
  );
  const cleanupBg = bg.capture();
  bg.emitEntries("largest-contentful-paint", [{ entryType: "largest-contentful-paint", startTime: 1200 }]);
  bg.pagehide();
  expect(bg.tracked.map((e) => e.options.props.metric)).toEqual(["TTFB"]);
  cleanupBg();

  // Visible tab hidden at t=1000 before a late LCP arrives at t=3000.
  const mid = await browserFixture({});
  const cleanupMid = mid.capture({ metrics: ["LCP", "FCP"] });
  mid.hide(1000);
  mid.emitEntries("largest-contentful-paint", [{ entryType: "largest-contentful-paint", startTime: 3000 }]);
  mid.emitEntries("paint", [{ entryType: "paint", name: "first-contentful-paint", startTime: 1500 }]);
  mid.pagehide();
  expect(mid.tracked).toHaveLength(0);
  cleanupMid();
});

test("computes bounded top-10 INP p98 using performance.interactionCount and deduplicates across remounts", async () => {
  const f = await browserFixture(
    { navigation: [{ entryType: "navigation", responseStart: 200 }] },
    { interactionCount: 100 },
  );
  const cleanup1 = f.capture({ metrics: ["TTFB", "INP"] });
  // Emit 15 interactions; top 10 are 150..60 (by tens). With interactionCount=100, idx = floor(100/50) = 2 -> 3rd longest = 130.
  const entries = Array.from({ length: 15 }, (_, i) => ({
    entryType: "event",
    interactionId: i + 1,
    duration: (i + 1) * 10,
  }));
  f.emitEntries("event", entries);
  f.hide();
  cleanup1();

  expect(f.tracked).toHaveLength(2);
  const byMetric = Object.fromEntries(f.tracked.map((e) => [e.options.props.metric, e.options.props.value]));
  expect(byMetric).toEqual({ TTFB: 200, INP: 130 });

  // Remounting on the same document must not duplicate already-reported metrics.
  const cleanup2 = f.capture({ metrics: ["TTFB", "INP"] });
  f.pagehide();
  cleanup2();
  expect(f.tracked).toHaveLength(2);
});

test("routePatterns report the load and interaction paths as route templates, like the tracker's pageviews", async () => {
  const f = await browserFixture(
    { navigation: [{ entryType: "navigation", responseStart: 210 }] },
    { initialPath: "/products/123" },
  );
  f.capture({ routePatterns: ["/products/[id]", "/users/:id?"] });
  f.emitEntries("largest-contentful-paint", [{ entryType: "largest-contentful-paint", startTime: 1500 }]);
  f.setPath("/users/42");
  f.emitEntries("event", [{ entryType: "event", interactionId: 3, duration: 260 }]);
  f.setPath("/about");
  f.hide();
  const byMetric = Object.fromEntries(f.tracked.map((e) => [e.options.props.metric, e.options.props.path]));
  // No visitor-specific path leaves the browser, and optional parameters use the reported :name spelling.
  expect(byMetric).toEqual({ LCP: "/products/:id", TTFB: "/products/:id", CLS: "/products/:id", INP: "/users/:id" });

  const explicit = await browserFixture({ navigation: [{ entryType: "navigation", responseStart: 210 }] }, { initialPath: "/products/123" });
  explicit.capture({ path: "/custom", routePatterns: ["/products/:id"], metrics: ["TTFB"] });
  explicit.hide();
  expect(explicit.tracked.map((e) => e.options.props.path)).toEqual(["/custom"]);

  const invalid = await browserFixture();
  expect(() => invalid.capture({ routePatterns: ["products/:id"] })).toThrow("Route templates must be absolute paths");
});

test("createTracker and createElectronTracker webVitals option reuses routePatterns and stays off by default", async () => {
  const [coreBundle, electronBundle] = await Promise.all([
    build({
      entryPoints: [import.meta.dir + "/core.ts"],
      bundle: true,
      write: false,
      format: "iife",
      globalName: "sdk",
      plugins: [{
        name: "upstream",
        setup(b) {
          b.onResolve({ filter: /^\.\/upstream\.js$/ }, () => ({ path: "upstream", namespace: "fake" }));
          b.onLoad({ filter: /.*/, namespace: "fake" }, () => ({ contents: "export const upstream = () => globalThis.upstream()", loader: "js" }));
        },
      }],
    }),
    build({
      entryPoints: [import.meta.dir + "/electron.ts"],
      bundle: true,
      write: false,
      format: "iife",
      globalName: "electronSdk",
      plugins: [{
        name: "upstream",
        setup(b) {
          b.onResolve({ filter: /^\.\/upstream\.js$/ }, () => ({ path: "upstream", namespace: "fake" }));
          b.onLoad({ filter: /.*/, namespace: "fake" }, () => ({ contents: "export const upstream = () => globalThis.upstream()", loader: "js" }));
        },
      }],
    }),
  ]);

  const runBrowser = (bundleText: string, href: string, init: (ctx: any) => void) => {
    const events: { name: string; options: any }[] = [];
    const docListeners: Record<string, ((e?: any) => void)[]> = {};
    const observers: { type: string; disconnected: boolean; cb: (list: { getEntries: () => any[] }) => void }[] = [];
    class FakePerformanceObserver {
      private record: { type: string; disconnected: boolean; cb: (list: { getEntries: () => any[] }) => void } | null = null;
      constructor(private cb: (list: { getEntries: () => any[] }) => void) {}
      observe(opts: { type: string }) {
        this.record = { type: opts.type, disconnected: false, cb: this.cb };
        observers.push(this.record);
      }
      takeRecords() { return []; }
      disconnect() { if (this.record) this.record.disconnected = true; }
    }
    const instance = {
      init() {},
      track(name: string, options: any) {
        events.push({ name, options });
        options.callback?.({ status: 202 });
      },
    };
    const context: any = {
      URL, URLSearchParams, console, setTimeout, clearTimeout,
      PerformanceObserver: FakePerformanceObserver,
      performance: { now: () => 500, getEntriesByType: (t: string) => t === "navigation" ? [{ entryType: "navigation", responseStart: 120 }] : [] },
      location: new URL(href),
      document: {
        visibilityState: "visible",
        querySelectorAll: () => [],
        addEventListener(type: string, fn: (e?: any) => void) { (docListeners[type] ??= []).push(fn); },
        removeEventListener(type: string, fn: (e?: any) => void) {
          docListeners[type] = (docListeners[type] ?? []).filter((item) => item !== fn);
        },
      },
      addEventListener() {},
      removeEventListener() {},
      upstream: () => instance,
    };
    context.window = context;
    runInNewContext(bundleText, context);
    init(context);
    return {
      events,
      observers,
      hide() {
        context.document.visibilityState = "hidden";
        for (const fn of docListeners.visibilitychange ?? []) fn({ timeStamp: 1000 });
      },
    };
  };

  // Off by default
  const off = runBrowser(coreBundle.outputFiles[0]!.text, "https://site.test/products/42", (ctx) => {
    ctx.sdk.createTracker({ domain: "site.test", apiHost: "https://collector.test", routePatterns: ["/products/:id"] });
  });
  expect(off.observers).toHaveLength(0);

  // Enabled with boolean true: inherits tracker routePatterns automatically
  const on = runBrowser(coreBundle.outputFiles[0]!.text, "https://site.test/products/42", (ctx) => {
    ctx.sdk.createTracker({ domain: "site.test", apiHost: "https://collector.test", routePatterns: ["/products/:id"], webVitals: true });
  });
  on.hide();
  await new Promise((r) => setTimeout(r, 15));
  const vitals = on.events.filter((e) => e.name === "Web Vitals");
  expect(vitals.length).toBeGreaterThanOrEqual(1);
  expect(vitals.find((e) => e.options.props.metric === "TTFB")?.options.props).toEqual({
    metric: "TTFB",
    value: 120,
    rating: "good",
    path: "/products/:id",
  });

  // Options object respects subset of metrics while still inheriting routePatterns
  const subset = runBrowser(coreBundle.outputFiles[0]!.text, "https://site.test/products/99", (ctx) => {
    ctx.sdk.createTracker({ domain: "site.test", apiHost: "https://collector.test", routePatterns: ["/products/:id"], webVitals: { metrics: ["TTFB"] } });
  });
  subset.hide();
  await new Promise((r) => setTimeout(r, 15));
  expect(subset.events.map((e) => e.options.props)).toEqual([{ metric: "TTFB", value: 120, rating: "good", path: "/products/:id" }]);

  // Electron hash routing resolves #/projects/7 through routePatterns
  const electron = runBrowser(electronBundle.outputFiles[0]!.text, "file:///app/index.html#/projects/7", (ctx) => {
    ctx.electronSdk.createElectronTracker({ domain: "desktop.test", apiHost: "https://collector.test", routePatterns: ["/projects/:id"], webVitals: { metrics: ["TTFB"] } });
  });
  electron.hide();
  await new Promise((r) => setTimeout(r, 15));
  expect(electron.events.map((e) => e.options.props)).toEqual([{ metric: "TTFB", value: 120, rating: "good", path: "/projects/:id" }]);

  // Repeated createTracker calls (HMR / Fast Refresh) tear down prior core-owned observers and let latest options win
  const seenCallbacks: string[] = [];
  const repeated = runBrowser(coreBundle.outputFiles[0]!.text, "https://site.test/products/7", (ctx) => {
    ctx.sdk.createTracker({
      domain: "site.test",
      apiHost: "https://collector.test",
      routePatterns: ["/products/:id"],
      webVitals: { metrics: ["TTFB"], onMetric: () => seenCallbacks.push("first") },
    });
    ctx.sdk.createTracker({
      domain: "site.test",
      apiHost: "https://collector.test",
      routePatterns: ["/products/:id"],
      webVitals: { metrics: ["TTFB"], onMetric: () => seenCallbacks.push("second") },
    });
  });
  expect(repeated.observers.filter((o) => o.disconnected).length).toBeGreaterThanOrEqual(1);
  repeated.hide();
  await new Promise((r) => setTimeout(r, 15));
  expect(seenCallbacks).toEqual(["second"]);

  // Passing webVitals: false/omitted on HMR reload tears down previous core-owned observers; null never throws
  const disabledAfterReload = runBrowser(coreBundle.outputFiles[0]!.text, "https://site.test/products/8", (ctx) => {
    ctx.sdk.createTracker({ domain: "site.test", apiHost: "https://collector.test", webVitals: { metrics: ["TTFB"] } });
    ctx.sdk.createTracker({ domain: "site.test", apiHost: "https://collector.test", webVitals: null });
  });
  expect(disabledAfterReload.observers.every((o) => o.disconnected)).toBe(true);
  disabledAfterReload.hide();
  await new Promise((r) => setTimeout(r, 15));
  expect(disabledAfterReload.events).toHaveLength(0);

  // Invalid webVitals.routePatterns fails fast even during SSR (no window); webVitals: null is safe
  const { createTracker } = await import("./core");
  expect(() => createTracker({ domain: "site.test", apiHost: "https://collector.test", webVitals: null as any })).not.toThrow();
  expect(() => createTracker({ domain: "site.test", apiHost: "https://collector.test", webVitals: { routePatterns: ["relative/path"] } })).toThrow("Route templates must be absolute paths");
});
