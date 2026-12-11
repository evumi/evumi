import { useEffect, useRef } from "react";
import { AppState, Dimensions, Platform } from "react-native";
import { androidRelease, createMobileTrackerRuntime, expoRouteTemplate, mobileUserAgent, type MobilePlatform, type MobileTracker, type MobileTrackerOptions, type ScreenOptions } from "./mobile.js";
import type { Properties } from "./core.js";

export { mobileUserAgent } from "./mobile.js";
export type { CaptureExceptionOptions, ErrorCaptureOptions } from "./error-report.js";
export type { MobileDevice, MobileStorage, MobileTracker, MobileTrackerOptions, ScreenOptions } from "./mobile.js";
export type { EventOptions, Properties, TrackResult } from "./core.js";

/** iOS and Android identify themselves; other platforms keep the runtime's User-Agent. */
function nativeUserAgent(options: MobileTrackerOptions): string | undefined {
  if (Platform.OS === "ios") {
    const version = Platform.constants?.osVersion ?? Platform.Version;
    return mobileUserAgent({ os: "ios", osVersion: String(version ?? ""), deviceType: options.deviceType ?? (Platform.isPad ? "tablet" : "mobile") }, options.appVersion);
  }
  if (Platform.OS === "android") {
    const release = Platform.constants?.Release ?? androidRelease(Number(Platform.Version));
    let deviceType = options.deviceType;
    if (!deviceType) {
      // Android's own tablet threshold: a smallest width of 600dp.
      try { const { width, height } = Dimensions.get("screen"); deviceType = Math.min(width, height) >= 600 ? "tablet" : "mobile"; }
      catch { deviceType = "mobile"; }
    }
    return mobileUserAgent({ os: "android", osVersion: String(release ?? ""), deviceType }, options.appVersion);
  }
  return undefined;
}
const foreground = (state: string | null | undefined) => state == null || state === "active" || state === "unknown";
const platform = (userAgent: string | undefined): MobilePlatform => ({
  userAgent,
  now: () => Date.now(),
  monotonic: () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now()),
  random: () => Math.random(),
  later: (callback, ms) => setTimeout(callback, ms),
  cancel: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
  isActive: () => foreground(AppState.currentState),
  onActiveChange(listener) {
    const subscription = AppState.addEventListener("change", state => listener(foreground(state)));
    return () => subscription?.remove();
  },
});

import type { ErrorCaptureOptions } from "./error-report.js";

type Registered = {
  fingerprint: string;
  refs: readonly unknown[];
  tracker: MobileTracker;
  isDestroyed: () => boolean;
};
const registryKey = Symbol.for("evumi.tracker.mobile.v1");

function errorsFingerprint(errors: ErrorCaptureOptions | undefined) {
  if (!errors) return null;
  return [
    errors.release ?? null,
    errors.maxPerPage ?? null,
    errors.dedupeWindowMs ?? null,
    errors.sampleRate ?? null,
    errors.ownOrigins ?? null,
    errors.ignoreErrors?.map(rule => (rule instanceof RegExp ? ["re", rule.source, rule.flags] : ["str", rule])) ?? null,
    typeof errors.enabled === "function" ? "fn" : (errors.enabled ?? null),
  ];
}
const sameRefs = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((value, i) => Object.is(value, b[i]));

/**
 * React Native and Expo. One tracker per site and collector: creating it again with the same
 * options (Fast Refresh, a re-rendered root) returns the existing one instead of observing the
 * app lifecycle twice.
 */
export function createMobileTracker(options: MobileTrackerOptions): MobileTracker {
  const host = globalThis as typeof globalThis & { [registryKey]?: Map<string, Registered> };
  const registry = host[registryKey] ??= new Map<string, Registered>();
  const key = JSON.stringify([options.domain, options.apiHost, options.endpoint ?? null]);
  const fingerprint = JSON.stringify([
    options.hostname ?? null,
    options.routePatterns ?? [],
    options.includeSearchParams ?? null,
    options.identity ?? "cookieless",
    options.appVersion ?? null,
    options.userAgent ?? null,
    options.deviceType ?? null,
    options.enabled !== false,
    errorsFingerprint(options.errors),
  ]);
  const refs = [
    options.storage ?? null,
    options.fetch ?? null,
    options.onError ?? null,
    options.randomUUID ?? null,
    typeof options.errors?.enabled === "function" ? options.errors.enabled : null,
    options.errors?.random ?? null,
    options.errors?.now ?? null,
  ];
  const existing = registry.get(key);
  if (existing && !existing.isDestroyed() && existing.fingerprint === fingerprint && sameRefs(existing.refs, refs))
    return existing.tracker;
  if (existing && !existing.isDestroyed()) existing.tracker.destroy();
  const tracker = createMobileTrackerRuntime(options, platform(options.userAgent ?? nativeUserAgent(options)));
  let destroyed = false;
  const rawDestroy = tracker.destroy.bind(tracker);
  tracker.destroy = () => {
    destroyed = true;
    const current = registry.get(key);
    if (current?.tracker === tracker) registry.delete(key);
    rawDestroy();
  };
  registry.set(key, { fingerprint, refs, tracker, isDestroyed: () => destroyed });
  return tracker;
}

export interface NavigationRoute { name: string; key?: string; params?: unknown; path?: string }
export interface NavigationSource { getCurrentRoute(): NavigationRoute | undefined }
export interface NavigationTrackingOptions {
  /** The screen to report for a route; return null to skip it. Defaults to the route name. */
  screen?: (route: NavigationRoute) => string | null | undefined;
  /** Properties for the screen view. Route params are never sent unless mapped here. */
  props?: (route: NavigationRoute) => Properties | undefined;
}
/**
 * React Navigation: pass the returned handlers to NavigationContainer.
 * `<NavigationContainer ref={ref} onReady={screens.onReady} onStateChange={screens.onStateChange}>`
 * A route is reported by its name ("Profile" as /Profile), so parameters such as IDs stay out of reports.
 */
export function trackReactNavigation(tracker: Pick<MobileTracker, "trackScreen">, navigation: NavigationSource, options: NavigationTrackingOptions = {}) {
  const report = () => {
    try {
      const route = navigation.getCurrentRoute();
      if (!route || typeof route.name !== "string") return;
      const screen = options.screen ? options.screen(route) : route.name;
      if (!screen) return;
      void tracker.trackScreen(screen, { key: route.key ?? screen, props: options.props?.(route) });
    } catch { /* Navigation not ready, or a host mapper threw: analytics must not break navigation. */ }
  };
  return { onReady: report, onStateChange: report };
}

export interface ExpoRouterTrackingOptions extends Pick<ScreenOptions, "props" | "searchParams"> {
  /** Set false until the router has a real location, or to pause tracking. */
  enabled?: boolean;
}
/**
 * Expo Router: call once in the root layout.
 * `useExpoRouterScreens(analytics, usePathname(), useSegments())`
 * Segments give the route template, so /users/123 is reported as /users/:id.
 */
export function useExpoRouterScreens(tracker: Pick<MobileTracker, "trackScreen">, pathname: string | null | undefined, segments: readonly string[], options: ExpoRouterTrackingOptions = {}) {
  const latest = useRef(options);
  latest.current = options;
  // Empty segments must not override a non-root pathname with "/".
  const template = segments.some(Boolean) ? expoRouteTemplate(segments) : undefined;
  const enabled = options.enabled !== false && !!pathname;
  useEffect(() => {
    if (!enabled) return;
    void tracker.trackScreen(pathname!, {
      ...(template ? { routeTemplate: template } : {}),
      props: latest.current.props,
      searchParams: latest.current.searchParams,
    });
  }, [tracker, enabled, pathname, template]);
}

/** The slice of React Native's global ErrorUtils the SDK uses. */
interface ErrorUtilsLike {
  getGlobalHandler?(): ((error: unknown, isFatal?: boolean) => void) | undefined;
  setGlobalHandler?(handler: (error: unknown, isFatal?: boolean) => void): void;
}
const handlerKey = Symbol.for("evumi.errors.native.v1");
/**
 * Opt-in: report uncaught JavaScript errors through React Native's global handler. The previous
 * handler (the red box in development, your crash reporter) always runs afterwards. A fatal
 * error is queued for delivery before the app exits; with `storage` configured the buffered
 * event is sent on the next launch. Native crashes are not JavaScript errors and are not covered.
 * Installing again replaces the earlier handler. Returns the uninstall function.
 */
export function captureErrors(tracker: Pick<MobileTracker, "captureException">): () => void {
  const utils = (globalThis as typeof globalThis & { ErrorUtils?: ErrorUtilsLike }).ErrorUtils;
  if (!utils?.setGlobalHandler || !utils.getGlobalHandler) return () => {};
  const host = globalThis as typeof globalThis & { [handlerKey]?: () => void };
  host[handlerKey]?.();
  const previous = utils.getGlobalHandler();
  let active = true;
  let target: Pick<MobileTracker, "captureException"> | undefined = tracker;
  const handler = (error: unknown, isFatal?: boolean) => {
    if (active && target) {
      try {
        void Promise.resolve(
          target.captureException(error, { source: "native", props: isFatal ? { fatal: true } : undefined }),
        ).catch(() => {});
      } catch { /* Reporting must not hide the error. */ }
    }
    previous?.(error, isFatal);
  };
  utils.setGlobalHandler(handler);
  const uninstall = () => {
    if (!active) return;
    active = false;
    target = undefined;
    // Only undo our own handler: another library may have wrapped it since.
    if (utils.getGlobalHandler?.() === handler && previous) utils.setGlobalHandler?.(previous);
    if (host[handlerKey] === uninstall) delete host[handlerKey];
  };
  host[handlerKey] = uninstall;
  return uninstall;
}
