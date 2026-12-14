import { browserIdentity } from "./browser-identity.js";
import { createBrowserErrorReporter, installErrorHandlers } from "./errors.js";
import type { CaptureExceptionOptions, ErrorCaptureOptions } from "./error-report.js";
import { paymentAttributionEndpoint, requestPaymentAttribution, type PaymentAttribution } from "./payments.js";
import { compileRoutes, reportPath, reportUrl, type CompiledRoutes } from "./routes.js";
import { upstream, type Payload, type Upstream } from "./upstream.js";
import { captureWebVitals, type WebVitalsOptions } from "./vitals.js";
export type Properties = Record<string, string | number | boolean>;
export interface TrackerOptions {
  domain: string;
  /** Origin or subpath prefix of your Evumi server, e.g. https://stats.example.com or https://myapp.com/_stats. */
  apiHost: string;
  /** Optional explicit event endpoint URL override, e.g. https://myapp.com/_collect. */
  endpoint?: string;
  /** Explicit templates; more specific static paths win. */
  routePatterns?: readonly string[];
  /** Defaults to campaign attribution parameters only. Hashes are never sent. */
  includeSearchParams?: readonly string[];
  /** Set false for private applications that must not send document.referrer. */
  captureReferrer?: boolean;
  captureOnLocalhost?: boolean;
  /** Opt-in first-party browser identity. Also enable it in site settings; default is cookieless. */
  identity?: "cookieless" | "browser";
  outboundLinks?: boolean;
  fileDownloads?: boolean;
  formSubmissions?: boolean;
  /**
   * Automatic Core Web Vitals capture (LCP, INP, CLS, FCP, TTFB).
   * Set `true` or pass WebVitalsOptions; `routePatterns` defaults to the tracker's `routePatterns`.
   */
  webVitals?: boolean | WebVitalsOptions;
  /**
   * JavaScript error capture. `captureException()` always works; set `auto: true` to also report
   * uncaught errors and unhandled promise rejections. Limits, sampling, release and consent
   * switch are described by ErrorCaptureOptions.
   */
  errors?: ErrorCaptureOptions & { auto?: boolean };
  /** Errors are also returned; adapters never throw into the application UI. */
  onError?: (error: Error) => void;
}
export interface EventOptions { props?: Properties; revenue?: { amount: number | string; currency: string }; interactive?: boolean; }
export interface PageviewOptions { url?: string; routeTemplate?: string; props?: Properties; /** Suppress document.referrer for this pageview when set to false. */ captureReferrer?: boolean; /** @deprecated Ignored: like Plausible, a pageview is sent when the pathname changes. */ navigationId?: string; }
export type TrackResult = { status: "sent" | "skipped" | "error"; error?: Error; httpStatus?: number };
export interface Tracker {
  pageview(options?: PageviewOptions): Promise<TrackResult>;
  track(name: string, options?: EventOptions): Promise<TrackResult>;
  /**
   * What to pass to your payment provider so its webhook can attribute the payment to this visit
   * (Stripe: `client_reference_id` and `metadata`). Resolves null when unavailable; never throws.
   */
  paymentAttribution(): Promise<PaymentAttribution | null>;
  /**
   * Report a caught error as one non-interactive "JavaScript Error" event: scrubbed message,
   * fingerprint, top frames, origin class and release. Never throws. Resolves skipped when the
   * per-page limit, the dedupe window, sampling, a consent switch or an opt-out drops it.
   */
  captureException(error: unknown, options?: CaptureExceptionOptions): Promise<TrackResult>;
}
type Runtime = { fingerprint: string; ready: Promise<Upstream>; routes: CompiledRoutes; currentUrl?: string; captureReferrer?: boolean; lastNavigation?: string; lastPage?: PageviewOptions; visible?: boolean; serial: Promise<unknown>; pending: number; };
const registryKey = Symbol.for("mizu.tracker.runtime.v1");
const vitalsRegistryKey = Symbol.for("evumi.tracker.vitals.v1");
/** Plausible defers the initial pageview of hidden and prerendered documents until they are shown. */
function whenVisible(): Promise<void> {
  const shown = () => document.visibilityState !== "hidden" && (document.visibilityState as string) !== "prerender" && !(document as { prerendering?: boolean }).prerendering;
  if (typeof document.addEventListener !== "function" || shown()) return Promise.resolve();
  return new Promise(resolve => {
    const check = () => {
      if (!shown()) return;
      document.removeEventListener("visibilitychange", check);
      document.removeEventListener("prerenderingchange", check);
      resolve();
    };
    document.addEventListener("visibilitychange", check);
    document.addEventListener("prerenderingchange", check);
  });
}

/** Internal renderer adaptation; public framework entrypoints share this transport. */
export interface TrackerEnvironment {
  key: string;
  resolveUrl: (url: string) => string;
  omitReferrer?: boolean;
}
/** Validate and resolve the event collection endpoint from apiHost (origin or subpath prefix) and optional endpoint override. */
export function resolveEventEndpoint(apiHost: string, endpointOverride?: string): { endpoint: string; hostOrigin: string; basePath: string; endpointUrl: URL } {
  let host: URL;
  try { host = new URL(apiHost); } catch { throw new Error("apiHost must be an HTTP(S) URL"); }
  if (!/^https?:$/.test(host.protocol) || host.username || host.password || host.search || host.hash)
    throw new Error("apiHost must be an HTTP(S) URL without credentials, query, or hash");
  const basePath = host.pathname.replace(/\/+$/, "");
  if (endpointOverride !== undefined) {
    let custom: URL;
    try { custom = new URL(endpointOverride); } catch { throw new Error("endpoint must be an HTTP(S) URL"); }
    if (!/^https?:$/.test(custom.protocol) || custom.username || custom.password || custom.search || custom.hash)
      throw new Error("endpoint must be an HTTP(S) URL without credentials, query, or hash");
    return { endpoint: custom.href, hostOrigin: host.origin, basePath, endpointUrl: custom };
  }
  const endpointUrl = new URL(`${basePath}/api/event`, host.origin);
  return { endpoint: endpointUrl.href, hostOrigin: host.origin, basePath, endpointUrl };
}
export function createTracker(options: TrackerOptions): Tracker {
  return createTrackerRuntime(options);
}
export function createTrackerRuntime(options: TrackerOptions, environment?: TrackerEnvironment): Tracker {
  if (options.identity && !["cookieless", "browser"].includes(options.identity)) throw new Error("Invalid identity mode");
  if (!options.domain.trim() || /[\s/,@?#]/.test(options.domain)) throw new Error("A single site domain is required");
  const { endpoint, hostOrigin, basePath, endpointUrl } = resolveEventEndpoint(options.apiHost, options.endpoint);
  const routes = compileRoutes(options.routePatterns);
  const vitalsRoutes =
    options.webVitals && typeof options.webVitals === "object" && options.webVitals.routePatterns
      ? compileRoutes(options.webVitals.routePatterns)
      : routes;
  const fingerprint = JSON.stringify([options.domain, endpoint, options.routePatterns || [], options.includeSearchParams || null, !!options.captureOnLocalhost, !!options.outboundLinks, !!options.fileDownloads, !!options.formSubmissions, environment?.key || "web", options.identity || "cookieless", options.captureReferrer !== false]);
  const fail = (cause: unknown): TrackResult => {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    try { options.onError?.(error); } catch { /* Analytics must not break the host app. */ }
    return { status: "error", error };
  };
  function runtime(): Runtime {
    const browser = window as Window & { [registryKey]?: Runtime };
    const existing = browser[registryKey];
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error("Evumi tracker is already configured differently on this page");
      return existing;
    }
    // Plausible's own script may share the page; only an Evumi script reporting here would double count.
    const scripts = typeof document.querySelectorAll === "function" ? Array.from(document.querySelectorAll<HTMLScriptElement>("script[data-domain]")) : [];
    const isRootApiHost = basePath === "";
    if (scripts.some(script => { try {
      const dataApi = script.getAttribute("data-api");
      if (dataApi) {
        const target = new URL(dataApi, location.href);
        if (target.href === endpointUrl.href) return true;
        return isRootApiHost && options.endpoint === undefined && target.origin === hostOrigin && target.origin !== location.origin;
      }
      if (!script.src) return false;
      const target = new URL(script.src, location.href);
      const effectiveEndpoint = new URL("/api/event", target.origin).href;
      if (effectiveEndpoint === endpointUrl.href) return true;
      if (isRootApiHost && options.endpoint === undefined && target.origin === hostOrigin) return true;
      if (!isRootApiHost && target.origin === hostOrigin && (target.pathname === basePath || target.pathname.startsWith(`${basePath}/`))) return true;
      return false;
    } catch { return false; } }))
      throw new Error("Remove the Evumi script tag reporting to this server before enabling the SDK to avoid double counting");
    const state: Runtime = { fingerprint, routes, ready: undefined!, serial: Promise.resolve(), pending: 0 };
    state.ready = Promise.resolve().then(async () => {
      const tracker = upstream();
      const anonymousId = options.identity === "browser" ? await browserIdentity(options.domain) : null;
      tracker.init({
        domain: options.domain, endpoint, autoCapturePageviews: false,
        // Leave window.plausible to a Plausible script on the same page; the SDK API is the Tracker.
        bindToWindow: false,
        captureOnLocalhost: !!options.captureOnLocalhost,
        outboundLinks: !!options.outboundLinks, fileDownloads: !!options.fileDownloads,
        formSubmissions: !!options.formSubmissions, logging: false,
        transformRequest: (payload: Payload) => ({
          ...payload,
          ...(anonymousId ? {evumi_id: anonymousId} : {}),
          ...(environment?.omitReferrer || options.captureReferrer === false || state.captureReferrer === false ? { r: null } : {}),
          u: state.currentUrl || reportUrl(environment?.resolveUrl(payload.u) || payload.u, routes, undefined, options.includeSearchParams),
        }),
      });
      return tracker;
    });
    browser[registryKey] = state;
    // Like Plausible, a page restored from the back/forward cache is a new pageview.
    if (typeof window.addEventListener === "function") window.addEventListener("pageshow", event => {
      if (event.persisted && state.lastPage) void dispatch("pageview", { props: state.lastPage.props }, state.lastPage, true);
    });
    return state;
  }
  function dispatch(name: string, eventOptions: EventOptions, page?: PageviewOptions, restored = false): Promise<TrackResult> {
    if (typeof window === "undefined" || typeof document === "undefined") return Promise.resolve({ status: "skipped" });
    try {
      const state = runtime();
      // Snapshot the navigation now; a slow chunk load must not rewrite queued pageviews to the latest URL.
      const baseUrl = environment?.resolveUrl(location.href) || location.href;
      const actualUrl = page?.url
        ? environment?.resolveUrl(new URL(page.url, baseUrl).href) || new URL(page.url, baseUrl).href
        : baseUrl;
      const normalizedUrl = page ? reportUrl(actualUrl, routes, page.routeTemplate, options.includeSearchParams) : undefined;
      // Plausible's SPA autocapture ignores query and hash changes: only a new pathname is a pageview.
      const navigation = page ? new URL(actualUrl).pathname : undefined;
      if (state.pending >= 64) return Promise.resolve(fail(new Error("Tracker queue is full")));
      state.pending++;
      let finish!: (result: TrackResult) => void;
      const task = new Promise<TrackResult>(resolve => { finish = resolve; });
      let settled = false;
      const done = (result: TrackResult) => { if (!settled) { settled = true; state.pending--; finish(result); } };
      // Serialize initialization and dispatch only. Slow requests must not delay navigation events.
      state.serial = state.serial.then(async () => {
        const upstream = await state.ready;
        if (page) {
          if (!state.visible) { await whenVisible(); state.visible = true; }
          if (!restored && state.lastNavigation === navigation) { done({status:"skipped"}); return; }
          state.currentUrl = normalizedUrl;
          state.captureReferrer = page.captureReferrer;
          state.lastNavigation = navigation;
          state.lastPage = { url: actualUrl, routeTemplate: page.routeTemplate, props: page.props, captureReferrer: page.captureReferrer };
        }
        const timeout = setTimeout(() => { if(page&&state.lastNavigation===navigation)state.lastNavigation=undefined; done(fail(new Error("Tracker request timed out"))); }, 310_000);
        try {
          upstream.track(name, { ...eventOptions, callback: (response?: { status?: number; error?: Error }) => {
            clearTimeout(timeout);
            if (response?.error || (response?.status !== undefined && response.status >= 400)) {
              if (page && state.lastNavigation === navigation) state.lastNavigation = undefined;
              done(fail(response.error || new Error(`Tracker request failed (${response.status})`)));
            } else done({status:response?.status===undefined?"skipped":"sent",httpStatus:response?.status});
          } });
        } catch(error) { clearTimeout(timeout); if(page&&state.lastNavigation===navigation)state.lastNavigation=undefined; throw error; }
      }).catch(error=>done(fail(error)));
      return task;
    } catch (error) { return Promise.resolve(fail(error)); }
  }
  const track = (name: string, event: EventOptions = {}) =>
    name === "pageview"
      ? Promise.resolve(fail(new Error("Use pageview() for navigation tracking")))
      : dispatch(name, event);
  const errorTracker = { track: (name: string, event: EventOptions) => dispatch(name, event) };
  const errors = createBrowserErrorReporter(errorTracker, options.errors);
  if (options.errors?.auto && typeof window !== "undefined") installErrorHandlers(errors);
  if (typeof window !== "undefined") {
    const host = window as Window & { [vitalsRegistryKey]?: () => void };
    host[vitalsRegistryKey]?.();
    delete host[vitalsRegistryKey];
    if (options.webVitals) {
      const vitalsOptions = typeof options.webVitals === "object" ? options.webVitals : {};
      host[vitalsRegistryKey] = captureWebVitals({ track }, {
        ...vitalsOptions,
        routePatterns: vitalsOptions.routePatterns ?? options.routePatterns,
        ...(!vitalsOptions.path && environment
          ? {
              path: () => {
                try {
                  return reportPath(new URL(environment.resolveUrl(location.href)).pathname, vitalsRoutes);
                } catch {
                  return "/";
                }
              },
            }
          : {}),
      });
    }
  }
  return {
    captureException: (error, capture) => errors.capture(error, capture),
    pageview: (page = {}) => dispatch("pageview", { props: page.props }, page),
    track,
    paymentAttribution: async () => typeof window === "undefined" ? null : requestPaymentAttribution({
      endpoint: paymentAttributionEndpoint(hostOrigin, basePath), domain: options.domain,
      url: environment?.resolveUrl(location.href) || location.href,
      browserId: options.identity === "browser" ? await browserIdentity(options.domain) : null,
    }),
  };
}
