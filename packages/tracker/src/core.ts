import { browserIdentity } from "./browser-identity.js";
import { compileRoutes, reportUrl, type CompiledRoutes } from "./routes.js";
import { upstream, type Payload, type Upstream } from "./upstream.js";
export type Properties = Record<string, string | number | boolean>;
export interface TrackerOptions {
  domain: string;
  /** Origin of your Evumi server, e.g. https://stats.example.com. */
  apiHost: string;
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
  /** Errors are also returned; adapters never throw into the application UI. */
  onError?: (error: Error) => void;
}
export interface EventOptions { props?: Properties; revenue?: { amount: number | string; currency: string }; interactive?: boolean; }
export interface PageviewOptions { url?: string; routeTemplate?: string; props?: Properties; /** @deprecated Ignored: like Plausible, a pageview is sent when the pathname changes. */ navigationId?: string; }
export type TrackResult = { status: "sent" | "skipped" | "error"; error?: Error; httpStatus?: number };
export interface Tracker {
  pageview(options?: PageviewOptions): Promise<TrackResult>;
  track(name: string, options?: EventOptions): Promise<TrackResult>;
}
type Runtime = { fingerprint: string; ready: Promise<Upstream>; routes: CompiledRoutes; currentUrl?: string; lastNavigation?: string; lastPage?: PageviewOptions; visible?: boolean; serial: Promise<unknown>; pending: number; };
const registryKey = Symbol.for("mizu.tracker.runtime.v1");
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
export function createTracker(options: TrackerOptions): Tracker {
  return createTrackerRuntime(options);
}
export function createTrackerRuntime(options: TrackerOptions, environment?: TrackerEnvironment): Tracker {
  if (options.identity && !["cookieless", "browser"].includes(options.identity)) throw new Error("Invalid identity mode");
  if (!options.domain.trim() || /[\s/,]/.test(options.domain)) throw new Error("A single site domain is required");
  const host = new URL(options.apiHost);
  if (!/^https?:$/.test(host.protocol) || host.username || host.password || host.search || host.hash || host.pathname !== "/") throw new Error("apiHost must be an HTTP(S) origin");
  const endpoint = new URL("/api/event", host).href;
  const routes = compileRoutes(options.routePatterns);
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
    if (scripts.some(script => { try { return new URL(script.getAttribute("data-api") || script.src, location.href).origin === host.origin; } catch { return false; } }))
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
          ...(environment?.omitReferrer || options.captureReferrer === false ? { r: null } : {}),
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
          state.lastNavigation = navigation;
          state.lastPage = { url: actualUrl, routeTemplate: page.routeTemplate, props: page.props };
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
  return {
    pageview: (page = {}) => dispatch("pageview", { props: page.props }, page),
    track: (name, event = {}) => name === "pageview" ? Promise.resolve(fail(new Error("Use pageview() for navigation tracking"))) : dispatch(name, event),
  };
}
