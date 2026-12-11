import { createDelivery, type Delivery, type DeliveryResult } from "./delivery.js";
import { campaignParameters, compileRoutes, normalizeRouteTemplate } from "./routes.js";
import type { EventOptions, Properties, TrackResult } from "./core.js";
import { createErrorReporter, type CaptureExceptionOptions, type ErrorCaptureOptions } from "./error-report.js";

// Platform-neutral core of the mobile SDK. It uses no DOM, URL, Blob or crypto globals (older
// React Native runtimes lack them) and never loads the Plausible browser script; the React
// Native entry point binds AppState, Platform and fetch to it.

/** AsyncStorage-compatible; synchronous stores (MMKV) work too. */
export interface MobileStorage {
  getItem(key: string): Promise<string | null | undefined> | string | null | undefined;
  setItem(key: string, value: string): Promise<unknown> | unknown;
  removeItem(key: string): Promise<unknown> | unknown;
}
export interface MobileTrackerOptions {
  domain: string;
  /** Origin or subpath prefix of your Evumi server, e.g. https://stats.example.com or https://api.myapp.com/_stats. */
  apiHost: string;
  /** Optional explicit event endpoint URL override, e.g. https://api.myapp.com/_collect. */
  endpoint?: string;
  /** Host shown in reports for screen URLs (app://<hostname>/<screen>). Defaults to the site domain. */
  hostname?: string;
  /** Explicit templates for concrete paths, e.g. /users/:id; more specific static paths win. */
  routePatterns?: readonly string[];
  /** Deep-link parameters to keep. Defaults to campaign attribution parameters only. */
  includeSearchParams?: readonly string[];
  /**
   * "install" keeps one random ID per installation in `storage`. Also choose the anonymous ID
   * mode in site settings; without both, or without storage, identification stays cookieless.
   */
  identity?: "cookieless" | "install";
  /** Persists the anonymous install ID and the five-minute retry buffer. Memory only when omitted. */
  storage?: MobileStorage;
  /** Reported as the version of the "Mobile App" client, e.g. 2.3.1. */
  appVersion?: string;
  /** Start disabled until the visitor consents. Defaults to true. */
  enabled?: boolean;
  /** Replaces the generated User-Agent header. Printable ASCII only. */
  userAgent?: string;
  /** Android has no tablet flag; defaults to a screen-width heuristic. */
  deviceType?: "mobile" | "tablet";
  /** UUID v4 source, e.g. expo-crypto's randomUUID. Defaults to crypto when the runtime has it. */
  randomUUID?: () => string;
  /** Custom fetch implementation. Defaults to globalThis.fetch. */
  fetch?: typeof globalThis.fetch;
  /** JavaScript error capture limits. The release defaults to appVersion. */
  errors?: ErrorCaptureOptions;
  /** Errors are also returned; the SDK never throws into the application UI. */
  onError?: (error: Error) => void;
}
export interface ScreenOptions {
  /** Route template reported instead of the concrete path, e.g. /users/[id] or /users/:id. */
  routeTemplate?: string;
  /** Deep-link query, e.g. Expo Router's useGlobalSearchParams(); only campaign parameters (or includeSearchParams) are sent. */
  searchParams?: Readonly<Record<string, string | readonly string[] | null | undefined>>;
  /** External referrer of a deep link, e.g. https://news.example/ or android-app://com.example. */
  referrer?: string;
  props?: Properties;
  /** Identity of this screen instance for deduplication. Defaults to the concrete path. */
  key?: string;
}
export interface MobileTracker {
  /** A screen view, reported as a pageview. A repeat of the current screen is skipped. */
  trackScreen(screen: string, options?: ScreenOptions): Promise<TrackResult>;
  track(name: string, options?: EventOptions): Promise<TrackResult>;
  /**
   * Report a caught error as one non-interactive "JavaScript Error" event: scrubbed message,
   * fingerprint, top frames and release. Never throws; resolves skipped when a limit, sampling or
   * the consent switch drops it.
   */
  captureException(error: unknown, options?: CaptureExceptionOptions): Promise<TrackResult>;
  /** Consent switch. Disabling drops buffered events and deletes the stored install ID. */
  setEnabled(enabled: boolean): Promise<void>;
  isEnabled(): boolean;
  /** Retry buffered events now, for example when connectivity returns. */
  flush(): void;
  /** Stop observing the app lifecycle. The persisted buffer is left for the next launch. */
  destroy(): void;
}
/** What the host runtime provides; injected so the core runs and is tested without React Native. */
export interface MobilePlatform {
  /** Sent as the User-Agent header. Undefined keeps the runtime's own (browsers forbid overriding it). */
  userAgent?: string;
  fetch?: typeof globalThis.fetch;
  now(): number;
  monotonic(): number;
  random(): number;
  uuid?: () => string;
  later(callback: () => void, ms: number): unknown;
  cancel(timer: unknown): void;
  /** Whether the app is in the foreground now. */
  isActive(): boolean;
  /** Foreground/background changes; returns an unsubscribe function. */
  onActiveChange(listener: (active: boolean) => void): () => void;
}

/** Engagement shorter than this is held back after a screen's first report, as the web tracker does. */
const ENGAGEMENT_INTERVAL = 3000;
/** The server starts a new visit after 30 minutes without events. */
const SESSION_TIMEOUT = 30 * 60_000;
/** How long a returning app may take to navigate (deep link, notification) before the current screen starts the new visit. */
const RETURN_DELAY = 1500;
const MAX_PENDING = 64;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const CAMPAIGN_PARAMS = new Set<string>(campaignParameters);

function stripCampaignParams(url: string): string {
  const mark = url.indexOf("?");
  if (mark < 0) return url;
  const keptPairs = url
    .slice(mark + 1)
    .split("&")
    .filter(pair => {
      if (!pair) return false;
      const eq = pair.indexOf("=");
      const name = decodeSegment(eq < 0 ? pair : pair.slice(0, eq));
      return !CAMPAIGN_PARAMS.has(name);
    });
  return keptPairs.length ? `${url.slice(0, mark)}?${keptPairs.join("&")}` : url.slice(0, mark);
}

export interface MobileDevice {
  os: "ios" | "android";
  /** Dotted OS version, e.g. 17.4 or 14. */
  osVersion?: string;
  deviceType?: "mobile" | "tablet";
}
/**
 * The User-Agent a native app sends: `EvumiApp/<app version> (<device>; <OS> <version>; Mobile|Tablet)`.
 * It carries what the collector classifies (OS, OS version, device class, app version) and nothing
 * else: no device model, no app name. Evumi reports the client as "Mobile App".
 */
export function mobileUserAgent(device: MobileDevice, appVersion?: string): string {
  const cleaned = (appVersion ?? "").trim().replace(/^[^0-9]+/, "").replace(/[^0-9A-Za-z._+-]+/g, "-").slice(0, 32).replace(/[^0-9A-Za-z]+$/, "");
  // The collector's bot rules read words such as "bot" anywhere in the header; a version is a number.
  const version = /bot|crawl|spider|check|archiv|transcod/i.test(cleaned) ? cleaned.match(/^\d+(?:\.\d+)*/)?.[0] ?? "" : cleaned;
  const osVersion = /^\d+(?:[._]\d+){0,3}$/.test(device.osVersion ?? "") ? ` ${device.osVersion!.replace(/_/g, ".")}` : "";
  const tablet = device.deviceType === "tablet";
  const system = device.os === "ios" ? `${tablet ? "iPad" : "iPhone"}; iOS${osVersion}` : `Android${osVersion}`;
  return `EvumiApp${version ? `/${version}` : ""} (${system}; ${tablet ? "Tablet" : "Mobile"})`;
}
/** Android release for an API level, for runtimes that expose only the level. */
export function androidRelease(apiLevel: number): string | undefined {
  const releases: Record<number, string> = { 21: "5.0", 22: "5.1", 23: "6.0", 24: "7.0", 25: "7.1", 26: "8.0", 27: "8.1", 28: "9", 29: "10", 30: "11", 31: "12", 32: "12", 33: "13", 34: "14", 35: "15", 36: "16" };
  return releases[apiLevel];
}
/** Expo Router segments (`useSegments()`) as a route template: ["(tabs)", "users", "[id]"] reports /users/:id. */
export function expoRouteTemplate(segments: readonly string[]): string {
  return "/" + segments.filter(Boolean).join("/");
}

function eventEndpoint(apiHost: string, endpoint?: string): string {
  const parse = (value: string, label: string) => {
    const match = /^(https?):\/\/([^/?#@\s]+)(\/[^?#\s]*)?$/i.exec(String(value).trim());
    if (!match) throw new Error(`${label} must be an HTTP(S) URL without credentials, query, or hash`);
    return { origin: `${match[1]!.toLowerCase()}://${match[2]!.toLowerCase()}`, path: match[3] || "" };
  };
  const host = parse(apiHost, "apiHost");
  if (endpoint !== undefined) {
    const custom = parse(endpoint, "endpoint");
    return custom.origin + (custom.path || "/");
  }
  return `${host.origin}${host.path.replace(/\/+$/, "")}/api/event`;
}
function decodeSegment(segment: string) {
  try { return decodeURIComponent(segment); } catch { return segment; }
}
/** A screen name ("Profile") or path ("/users/123?utm_source=push") as an encoded pathname and its query. */
function parseScreen(screen: string): { pathname: string; query: [string, string][] } {
  if (typeof screen !== "string" || !screen.trim()) throw new Error("A screen name or path is required");
  const text = screen.trim();
  if (!text.startsWith("/")) return { pathname: "/" + encodeURIComponent(text), query: [] };
  if (text.startsWith("//") || text.includes("\\")) throw new Error("Screen paths must be absolute application paths");
  const [location = ""] = text.split("#");
  const mark = location.indexOf("?");
  const path = mark < 0 ? location : location.slice(0, mark);
  const query: [string, string][] = [];
  if (mark >= 0) for (const pair of location.slice(mark + 1).split("&")) {
    if (!pair) continue;
    const equals = pair.indexOf("=");
    const name = decodeSegment((equals < 0 ? pair : pair.slice(0, equals)).replace(/\+/g, " "));
    query.push([name, equals < 0 ? "" : decodeSegment(pair.slice(equals + 1).replace(/\+/g, " "))]);
  }
  return { pathname: path.split("/").map(segment => encodeURIComponent(decodeSegment(segment))).join("/") || "/", query };
}
function utf8Length(text: string) {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes++;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}
function uuidSource(options: MobileTrackerOptions, platform: MobilePlatform): () => string {
  const random = (): string => {
    const provided = options.randomUUID?.() ?? platform.uuid?.();
    if (provided !== undefined) {
      if (!UUID_V4.test(provided)) throw new Error("randomUUID must return a version 4 UUID");
      return provided.toLowerCase();
    }
    const source = (globalThis as { crypto?: { randomUUID?: () => string; getRandomValues?: (array: Uint8Array) => Uint8Array } }).crypto;
    if (typeof source?.randomUUID === "function") return source.randomUUID();
    const bytes = new Uint8Array(16);
    if (typeof source?.getRandomValues === "function") source.getRandomValues(bytes);
    // Hermes without a crypto polyfill: unique enough for retry receipts and an anonymous ID,
    // neither of which is a secret. Pass randomUUID for a cryptographic source.
    else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(platform.random() * 256);
    bytes[6] = (bytes[6]! & 15) | 64;
    bytes[8] = (bytes[8]! & 63) | 128;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };
  return random;
}
/** A synchronous view of one asynchronous storage key: reads come from memory, writes follow in order. */
function bufferedKey(storage: MobileStorage, key: string, initial: string | null) {
  let value = initial, written = initial, attached = true, chain: Promise<unknown> = Promise.resolve();
  const write = () => {
    chain = chain.then(async () => {
      if (!attached || written === value) return;
      const next = value;
      try {
        if (next === null) await storage.removeItem(key);
        else await storage.setItem(key, next);
        written = next;
      } catch { /* Storage denied or full: the bounded in-memory buffer still retries. */ }
    });
  };
  return {
    getItem: () => value,
    setItem: (_key: string, next: string) => { value = next; write(); },
    removeItem: (_key?: string) => { value = null; write(); },
    detach() { attached = false; },
    settled: () => chain,
  };
}

/** `since` is the monotonic time engagement started running, or null while the app is in the background. */
type Screen = { url: string; key: string; props?: Properties; engaged: number; since: number | null; reported: boolean };

export function createMobileTrackerRuntime(options: MobileTrackerOptions, platform: MobilePlatform): MobileTracker {
  const domain = String(options.domain ?? "").trim();
  if (!domain || /[\s/,@?#]/.test(domain)) throw new Error("A single site domain is required");
  if (options.identity && !["cookieless", "install"].includes(options.identity)) throw new Error("Invalid identity mode");
  const endpoint = eventEndpoint(options.apiHost, options.endpoint);
  const hostname = (options.hostname ?? domain).trim().toLowerCase().replace(/:\d+$/, "");
  if (!HOSTNAME.test(hostname)) throw new Error("hostname must be a host name without scheme, port or path");
  const userAgent = options.userAgent ?? platform.userAgent;
  if (userAgent !== undefined && !/^[\x20-\x7e]+$/.test(userAgent)) throw new Error("userAgent must be printable ASCII");
  const routes = compileRoutes(options.routePatterns);
  const kept = new Set(options.includeSearchParams ?? campaignParameters);
  const storage = options.storage;
  const queueKey = `evumi:mobile:queue:v1:${JSON.stringify([endpoint, domain])}`;
  const identityKey = `evumi:mobile:install:v1:${domain}`;
  const uuid = uuidSource(options, platform);
  const origin = `app://${hostname}`;

  let enabled = options.enabled !== false, destroyed = false, pending = 0;
  let installId: string | null = null;
  let delivery: Delivery | undefined, buffer: ReturnType<typeof bufferedKey> | undefined;
  let screen: Screen | undefined, lastKey: string | undefined;
  /** The screen the app last asked for, kept in memory so that giving consent can report where the visitor is. */
  let latest: { name: string; options: ScreenOptions } | undefined;
  let active = platform.isActive(), inactiveAt = active ? 0 : platform.now();
  /** The visit ended while the app was away and no screen has started the next one yet. */
  let returning = false, returnTimer: unknown;

  const fail = (cause: unknown): TrackResult => {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    try { options.onError?.(error); } catch { /* Analytics must not break the host app. */ }
    return { status: "error", error };
  };
  /** One ID per installation, like the browser SDK's per-origin ID; never invented without storage. */
  async function loadInstallId(): Promise<string | null> {
    if (options.identity !== "install" || !storage || !enabled || destroyed) return null;
    try {
      const stored = await storage.getItem(identityKey);
      if (!enabled || destroyed) return null;
      if (typeof stored === "string" && UUID_V4.test(stored)) return stored.toLowerCase();
      const created = uuid();
      await storage.setItem(identityKey, created);
      return !enabled || destroyed ? null : created;
    } catch { return null; }
  }
  async function forget() {
    installId = null;
    if (destroyed) return;
    buffer?.removeItem();
    try { await storage?.removeItem(identityKey); } catch { /* Nothing more can be removed. */ }
    await buffer?.settled();
  }
  function wakeDelivery() {
    if (destroyed || !enabled) return;
    if (delivery) delivery.wake(endpoint, domain);
    else serial = serial.then(() => { if (!destroyed && enabled) delivery?.wake(endpoint, domain); }).catch(() => {});
  }
  function post(url: string, body: string, callback: (result: DeliveryResult) => void) {
    const send = options.fetch ?? platform.fetch ?? globalThis.fetch;
    if (typeof send !== "function") throw new Error("Fetch API is unavailable; pass a custom fetch implementation");
    const controller = typeof AbortController === "function" ? new AbortController() : undefined;
    // A browser (React Native Web) keeps its own User-Agent; text/plain avoids a CORS preflight there.
    const headers: Record<string, string> = userAgent ? { "Content-Type": "application/json", "User-Agent": userAgent } : { "Content-Type": "text/plain" };
    Promise.resolve().then(() => send(url, { method: "POST", headers, body, ...(controller ? { signal: controller.signal } : {}) }))
      .then(response => callback({ status: response.status, retryAfter: response.headers?.get?.("Retry-After") ?? null }))
      .catch(error => callback({ error: error instanceof Error ? error : new Error("Tracker network error") }));
    return () => controller?.abort();
  }
  // Read storage once before the first send: the retry buffer of the previous launch and the install ID.
  let serial: Promise<unknown> = (async () => {
    let saved: string | null = null;
    if (storage) {
      try { const value = await storage.getItem(queueKey); saved = typeof value === "string" ? value : null; } catch { /* Start with an empty buffer. */ }
      if (destroyed) return;
      buffer = bufferedKey(storage, queueKey, saved);
    }
    if (destroyed) return;
    delivery = createDelivery({
      now: platform.now, monotonic: platform.monotonic, random: platform.random, uuid,
      enabled: () => enabled && !destroyed,
      storage: buffer, later: platform.later, cancel: platform.cancel, post, size: utf8Length,
    });
    if (enabled) {
      installId = await loadInstallId();
      if (destroyed || !enabled) return;
      // Flush any unexpired buffer left by the previous launch even before a new event is sent.
      if (saved) delivery.wake(endpoint, domain);
    } else {
      await forget();
    }
  })().catch(() => {});

  function enqueue(payload: Record<string, unknown>, onResult?: (result: TrackResult) => void): Promise<TrackResult> {
    if (pending >= MAX_PENDING) return Promise.resolve(fail(new Error("Tracker queue is full")));
    pending++;
    const task = new Promise<TrackResult>(resolve => {
      let settled = false;
      const done = (result: TrackResult) => {
        if (settled) return;
        settled = true;
        pending--;
        try { onResult?.(result); } catch { /* Bookkeeping must not hide the result. */ }
        resolve(result);
      };
      // Serialize preparation only; the delivery layer sends without waiting for earlier responses.
      serial = serial.then(() => {
        if (!enabled || destroyed || !delivery) return done({ status: "skipped" });
        delivery.send(endpoint, installId ? { ...payload, evumi_id: installId } : payload, response => {
          if (response.error || (response.status !== undefined && response.status >= 400))
            done(fail(response.error || new Error(`Tracker request failed (${response.status})`)));
          else done({ status: response.status === undefined ? "skipped" : "sent", httpStatus: response.status });
        });
      }).catch(error => done(fail(error)));
    });
    return task;
  }
  const elapsed = (current: Screen) => current.engaged + (current.since === null ? 0 : Math.max(0, platform.monotonic() - current.since));
  /** Same event the web tracker sends for a page, without a scroll depth. */
  function reportEngagement() {
    if (!screen) return;
    const time = Math.round(elapsed(screen));
    if (time <= 0 || (screen.reported && time < ENGAGEMENT_INTERVAL)) return;
    void enqueue({ n: "engagement", u: screen.url, d: domain, e: time, ...(screen.props ? { p: screen.props } : {}) });
    screen.engaged = 0;
    screen.since = active ? platform.monotonic() : null;
    screen.reported = true;
  }
  const pageview = (current: Screen, referrer?: string) => ({
    n: "pageview", u: current.url, d: domain,
    ...(referrer ? { r: referrer } : {}), ...(current.props ? { p: current.props } : {}),
  });
  const cancelReturn = () => { if (returnTimer !== undefined) { platform.cancel(returnTimer); returnTimer = undefined; } };
  const unsubscribe = platform.onActiveChange(next => {
    if (destroyed || next === active) return;
    active = next;
    if (!next) {
      inactiveAt = platform.now();
      cancelReturn();
      if (screen) { screen.engaged = elapsed(screen); screen.since = null; }
      if (enabled && !returning) reportEngagement();
      return;
    }
    if (inactiveAt && platform.now() - inactiveAt >= SESSION_TIMEOUT) {
      returning = true;
      // The previous visit timed out: strip stale campaign attribution immediately so any custom
      // track() fired during the RETURN_DELAY period cannot inherit the prior visit's tags.
      if (screen) screen.url = stripCampaignParams(screen.url);
    }
    inactiveAt = 0;
    if (screen) screen.since = platform.monotonic();
    // The visit has ended on the server, so the screen the visitor returns to starts the next one.
    // A deep link or notification that brought the app back navigates within a moment: that
    // screen, with its campaign and referrer, must be the entry instead.
    if (returning && screen && enabled) returnTimer = platform.later(() => {
      returnTimer = undefined;
      if (destroyed || !enabled || !returning || !screen || !active) return;
      returning = false;
      screen.url = stripCampaignParams(screen.url);
      screen.engaged = 0;
      screen.since = platform.monotonic();
      screen.reported = false;
      void enqueue(pageview(screen));
    }, RETURN_DELAY);
    wakeDelivery();
  });

  function trackScreen(name: string, screenOptions: ScreenOptions = {}): Promise<TrackResult> {
    if (destroyed) return Promise.resolve({ status: "skipped" });
    latest = { name, options: screenOptions };
    if (!enabled) return Promise.resolve({ status: "skipped" });
    try {
      const { pathname, query } = parseScreen(name);
      const template = screenOptions.routeTemplate
        ? normalizeRouteTemplate(screenOptions.routeTemplate)
        : routes.find(route => route.matcher.test(pathname))?.template;
      const key = screenOptions.key ?? pathname;
      // After a long absence even the same screen is a new entry, with this call's campaign and referrer.
      if (lastKey === key && !returning) return Promise.resolve({ status: "skipped" });
      for (const [param, value] of Object.entries(screenOptions.searchParams ?? {}))
        for (const item of Array.isArray(value) ? value : [value]) if (typeof item === "string") query.push([param, item]);
      const search = query.filter(([param]) => kept.has(param)).map(([param, value]) => `${encodeURIComponent(param)}=${encodeURIComponent(value)}`).join("&");
      const props = screenOptions.props && Object.keys(screenOptions.props).length ? { ...screenOptions.props } : undefined;
      if (returning) { returning = false; cancelReturn(); }
      else reportEngagement();
      const next: Screen = {
        url: origin + (template ? template.replace(/(:\w+)[?*+]/g, "$1") : pathname) + (search ? `?${search}` : ""),
        key, props, engaged: 0, since: active ? platform.monotonic() : null, reported: false,
      };
      screen = next;
      lastKey = key;
      // A screen that could not be delivered may be reported again.
      return enqueue(pageview(next, screenOptions.referrer), result => { if (result.status === "error" && lastKey === key) lastKey = undefined; });
    } catch (error) { return Promise.resolve(fail(error)); }
  }

  // A native bundle has no origin in its frames, so they classify as the app's own.
  // Bind tracker consent/lifecycle state so pre-consent or post-destroy errors never burn budgets.
  const errorEnabled = options.errors?.enabled;
  const errors = createErrorReporter(
    (name, event) => api.track(name, event),
    {
      ...options.errors,
      release: options.errors?.release ?? options.appVersion,
      enabled: () => {
        if (!enabled || destroyed) return false;
        if (typeof errorEnabled === "function") return errorEnabled();
        return errorEnabled !== false;
      },
    },
  );
  const api: MobileTracker = {
    captureException: (error, capture) => errors.capture(error, capture),
    trackScreen,
    track(name, event = {}) {
      if (!enabled || destroyed) return Promise.resolve({ status: "skipped" });
      const eventName = typeof name === "string" ? name.trim() : "";
      if (!eventName) return Promise.resolve(fail(new Error("Event name is required")));
      if (eventName === "pageview") return Promise.resolve(fail(new Error("Use trackScreen() for screen views")));
      if (eventName === "engagement") return Promise.resolve(fail(new Error("Engagement is reported automatically")));
      return enqueue({
        n: eventName, u: screen?.url ?? `${origin}/`, d: domain,
        ...(event.props && Object.keys(event.props).length ? { p: event.props } : {}),
        ...(event.revenue ? { $: event.revenue } : {}),
        ...(event.interactive === false ? { i: false } : {}),
      });
    },
    setEnabled(next) {
      if (destroyed || enabled === !!next) return serial.then(() => {});
      enabled = !!next;
      if (!enabled) {
        screen = undefined;
        lastKey = undefined;
        returning = false;
        cancelReturn();
        // Cancels buffered and in-flight events, then removes what was stored.
        serial = serial.then(async () => { delivery?.wake(); await forget(); }).catch(() => {});
      } else {
        serial = serial.then(async () => { installId = await loadInstallId(); }).catch(() => {});
        // Navigation callbacks only fire on the next navigation: count the screen consent was given on.
        if (latest) void trackScreen(latest.name, latest.options);
      }
      return serial.then(() => {});
    },
    isEnabled: () => enabled && !destroyed,
    flush() { wakeDelivery(); },
    destroy() {
      if (destroyed) return;
      // Leave the stored buffer for the next launch: detach before the delivery layer clears it.
      buffer?.detach();
      destroyed = true;
      cancelReturn();
      try { unsubscribe(); } catch { /* Already removed. */ }
      delivery?.wake();
    },
  };
  return api;
}
