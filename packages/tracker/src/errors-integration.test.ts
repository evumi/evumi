import { expect, mock, test } from "bun:test";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";
import { createElement } from "react";

async function browser({ errors = { auto: true } as Record<string, unknown>, ignored = false } = {}) {
  // Only the bundled upstream capture is replaced; the tracker runtime and the error reporter are real.
  const output = await build({ entryPoints: [import.meta.dir + "/core.ts"], bundle: true, write: false, format: "iife", globalName: "sdk",
    plugins: [{ name: "upstream", setup(b) {
      b.onResolve({ filter: /^\.\/upstream\.js$/ }, () => ({ path: "upstream", namespace: "fake" }));
      b.onLoad({ filter: /.*/, namespace: "fake" }, () => ({ contents: "export const upstream = () => globalThis.upstream()", loader: "js" }));
    } }] });
  const events: { name: string; url: string; options: any }[] = [];
  let transform: (payload: any) => any;
  const instance = {
    init(options: any) { transform = options.transformRequest; },
    track(name: string, options: any) {
      // The upstream script drops everything when the visitor opted out.
      if (ignored) return options.callback({ status: undefined });
      events.push({ name, url: transform({ u: "https://site.test/cart?coupon=SECRET" }).u, options });
      options.callback({ status: 202 });
    },
  };
  const listeners: Record<string, ((event: any) => void)[]> = {};
  const context: any = { URL, URLSearchParams, console, location: new URL("https://site.test/cart?coupon=SECRET"), setTimeout() { return 1; }, clearTimeout() {},
    document: { visibilityState: "visible", addEventListener() {}, removeEventListener() {}, querySelectorAll: () => [] },
    addEventListener(type: string, fn: (event: any) => void) { (listeners[type] ??= []).push(fn); },
    removeEventListener(type: string, fn: (event: any) => void) { listeners[type] = (listeners[type] ?? []).filter(l => l !== fn); },
    upstream: () => instance };
  context.window = context;
  runInNewContext(output.outputFiles[0]!.text, context);
  const tracker = context.sdk.createTracker({ domain: "site.test", apiHost: "https://collector.test", routePatterns: ["/cart"], errors: { release: "1.4.0", dedupeWindowMs: 0, ...errors } });
  const settle = () => new Promise(resolve => setTimeout(resolve, 5));
  return { tracker, events, listeners, settle, fire: (type: string, event: any) => { for (const fn of [...(listeners[type] ?? [])]) fn(event); } };
}

test("captureException sends one non-interactive JavaScript Error event through the normal delivery path", async () => {
  const f = await browser({ errors: {} });
  const result = await f.tracker.captureException(new TypeError("x is not a function at /pay?card=4111111111111111"), { props: { area: "checkout" } });
  expect(result.status).toBe("sent");
  expect(f.events).toHaveLength(1);
  const { name, options, url } = f.events[0]!;
  expect(name).toBe("JavaScript Error");
  expect(options.interactive).toBe(false);
  // It travels as an ordinary custom event on the current page, never as a pageview.
  expect(url).not.toContain("SECRET");
  expect(options.props).toMatchObject({ type: "TypeError", release: "1.4.0", area: "checkout", source: "manual" });
  expect(JSON.stringify(options.props)).not.toContain("4111111111111111");
  expect(f.listeners.error ?? []).toHaveLength(0);
});

test("errors.auto reports uncaught errors and rejections; it is off by default", async () => {
  const off = await browser({ errors: {} });
  expect(off.listeners.error ?? []).toHaveLength(0);
  const f = await browser();
  f.fire("error", { message: "boom", filename: "https://site.test/app.js", lineno: 3, colno: 4, error: null });
  f.fire("unhandledrejection", { reason: new Error("later") });
  await f.settle();
  expect(f.events.map(e => [e.name, e.options.props.source])).toEqual([["JavaScript Error", "window"], ["JavaScript Error", "promise"]]);
});

test("an opted-out visitor sends nothing: the upstream drops the event and the result is not sent", async () => {
  const f = await browser({ ignored: true, errors: {} });
  expect((await f.tracker.captureException(new Error("x"))).status).toBe("skipped");
  const gated = await browser({ errors: { enabled: () => false } });
  expect((await gated.tracker.captureException(new Error("x"))).status).toBe("skipped");
  expect(gated.events).toHaveLength(0);
});

test("EvumiErrorBoundary reports a render error once as a boundary event and renders its fallback", async () => {
  const { EvumiErrorBoundary } = await import("./react");
  const captured: { error: unknown; options: any }[] = [];
  const tracker = { captureException: async (error: unknown, options?: unknown) => { captured.push({ error, options }); return { status: "sent" as const }; } };
  const boundary = new EvumiErrorBoundary({ tracker, props: { area: "cart" }, fallback: (error: unknown, reset: () => void) => createElement("p", { onClick: reset }, String(error)), children: "child" });
  expect(boundary.render()).toBe("child");
  const failure = new Error("render failed");
  boundary.state = EvumiErrorBoundary.getDerivedStateFromError(failure) as typeof boundary.state;
  boundary.componentDidCatch(failure, { componentStack: "" });
  expect(captured).toEqual([{ error: failure, options: { source: "boundary", props: { area: "cart" } } }]);
  expect((boundary.render() as any).props.children).toBe("Error: render failed");
  // A tracker that throws never breaks the fallback.
  const broken = new EvumiErrorBoundary({ tracker: { captureException() { throw new Error("tracker"); } }, fallback: "oops" });
  broken.state = { error: failure, failed: true };
  expect(() => broken.componentDidCatch(failure, { componentStack: "" })).not.toThrow();
  expect(broken.render()).toBe("oops");
});

// React Native: the same three APIs as react-native.test.ts.
const native = {
  AppState: { currentState: "active" as string | null, addEventListener: () => ({ remove() {} }) },
  Platform: { OS: "ios", Version: "17.4", isPad: false, constants: { osVersion: "17.4" } },
  Dimensions: { get: () => ({ width: 390, height: 844 }) },
};
mock.module("react-native", () => native);

test("React Native: captureException carries appVersion as the release; the global handler chains the previous one and uninstalls", async () => {
  const { createMobileTracker, captureErrors } = await import("./react-native");
  const requests: any[] = [];
  const fetch = (async (_url: unknown, request?: RequestInit) => { requests.push(JSON.parse(String(request?.body))); return new Response(null, { status: 202 }); }) as unknown as typeof globalThis.fetch;
  const tracker = createMobileTracker({ domain: "rn-errors.example.com", apiHost: "https://collector.test", appVersion: "2.3.1", fetch, errors: { dedupeWindowMs: 0 } });
  await tracker.trackScreen("/Cart");
  expect((await tracker.captureException(new Error("native boom"))).status).toBe("sent");
  const handled: unknown[] = [];
  let current: ((error: unknown, fatal?: boolean) => void) | undefined = (error, fatal) => { handled.push([error, fatal]); };
  const original = current;
  (globalThis as any).ErrorUtils = { getGlobalHandler: () => current, setGlobalHandler: (handler: typeof current) => { current = handler; } };
  const stop = captureErrors(tracker);
  expect(current).not.toBe(original);
  const failure = new Error("fatal");
  current!(failure, true);
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(handled).toEqual([[failure, true]]);
  const events = requests.filter(body => body.n === "JavaScript Error");
  expect(events.map(body => [body.p.message, body.p.release, body.p.source, body.i])).toEqual([["native boom", "2.3.1", "manual", false], ["fatal", "2.3.1", "native", false]]);
  expect(events[1].p.fatal).toBe(true);
  stop();
  expect(current).toBe(original);
  tracker.destroy();
});
