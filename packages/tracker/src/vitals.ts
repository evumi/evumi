import type { Tracker } from "./core.js";
import { compileRoutes, reportPath } from "./routes.js";
import { WEB_VITALS_EVENT_NAME, WEB_VITAL_NAMES, rateWebVital, type WebVitalName, type WebVitalRating } from "./vitals-thresholds.js";

export { rateWebVital, WEB_VITALS_EVENT_NAME, WEB_VITAL_NAMES, WEB_VITAL_THRESHOLDS } from "./vitals-thresholds.js";
export type { WebVitalName, WebVitalRating } from "./vitals-thresholds.js";

export interface WebVitalMetric {
  name: WebVitalName;
  value: number;
  rating: WebVitalRating;
  path: string;
}

export interface WebVitalsOptions {
  /** Custom event name sent to Evumi. Defaults to "Web Vitals", the name the Web Vitals report reads. */
  eventName?: string;
  /** Subset of Core Web Vitals to capture. Defaults to all five metrics. */
  metrics?: readonly WebVitalName[];
  /** Override reported path. Defaults to window.location.pathname, grouped by routePatterns. */
  path?: string | (() => string);
  /**
   * The same templates as createTracker's routePatterns, so /products/123 is reported as
   * /products/:id and the report groups by page like the Pages report. Ignored when path is set.
   */
  routePatterns?: readonly string[];
  /** Optional callback invoked when each metric is flushed. */
  onMetric?: (metric: WebVitalMetric) => void;
}

function roundMetric(name: WebVitalName, value: number): number {
  const clamped = Math.max(0, value);
  return name === "CLS" ? Math.round(clamped * 10000) / 10000 : Math.round(clamped);
}

interface LayoutShiftEntry extends PerformanceEntry {
  value: number;
  hadRecentInput: boolean;
}

interface EventTimingEntry extends PerformanceEntry {
  interactionId?: number;
}

interface NavigationTimingEntry extends PerformanceEntry {
  responseStart: number;
  activationStart?: number;
}

interface InteractionRecord {
  id: number;
  duration: number;
  path: string;
}

const MAX_INTERACTIONS = 10;
const reportedByDocument = new WeakMap<Document, Set<WebVitalName>>();

/**
 * Opt-in, zero-dependency Core Web Vitals capture using browser PerformanceObserver APIs.
 * Sends structured non-interactive custom events on visibilitychange (hidden) or pagehide.
 * Returns a cleanup function; safe no-op during SSR.
 */
export function captureWebVitals(
  tracker: Pick<Tracker, "track">,
  options: WebVitalsOptions = {},
): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }
  const enabled = new Set<WebVitalName>(options.metrics ?? WEB_VITAL_NAMES);
  if (enabled.size === 0) return () => {};

  const eventName = options.eventName?.trim() || WEB_VITALS_EVENT_NAME;
  // Invalid templates fail here, at setup, like createTracker.
  const routes = compileRoutes(options.routePatterns);
  const observers: PerformanceObserver[] = [];
  const latest = new Map<WebVitalName, number>();
  let reported = reportedByDocument.get(document);
  if (!reported) {
    reported = new Set<WebVitalName>();
    reportedByDocument.set(document, reported);
  }
  let activationStart = 0;

  let firstHiddenTime = document.visibilityState === "hidden" ? 0 : Infinity;
  let everVisible = document.visibilityState !== "hidden";

  // CLS session window tracking (max 1s gap between shifts, max 5s total window).
  let clsMax = 0;
  let clsSessionValue = 0;
  let clsSessionStart = 0;
  let clsLastEntryTime = 0;
  let clsObserved = false;
  let clsSupported = false;

  // Bounded top-10 longest INP interactions (O(1) memory).
  const topInteractions: InteractionRecord[] = [];
  const interactionMap = new Map<number, InteractionRecord>();
  let highestInteractionId = 0;
  let fallbackInteractionCount = 0;

  const currentPath = (): string => {
    try {
      if (typeof options.path === "function") return options.path();
      if (typeof options.path === "string" && options.path) return options.path;
      return reportPath(typeof location !== "undefined" && location.pathname ? location.pathname : "/", routes);
    } catch {
      return "/";
    }
  };

  // Load metrics (TTFB, FCP, LCP, CLS) belong to the initial document load path,
  // not a later SPA route the user navigated to before hiding the tab.
  const initialPath = currentPath();

  const observe = (
    observerOptions: PerformanceObserverInit & { durationThreshold?: number },
    onEntries: (entries: readonly PerformanceEntry[]) => void,
  ): boolean => {
    if (typeof PerformanceObserver !== "function") return false;
    try {
      const po = new PerformanceObserver((list) => {
        onEntries(list.getEntries());
      });
      po.observe(observerOptions);
      observers.push(po);
      return true;
    } catch {
      // Unsupported entry type in this browser; skip silently.
      return false;
    }
  };

  const recordNavigation = (entry: NavigationTimingEntry) => {
    if (typeof entry.activationStart === "number" && Number.isFinite(entry.activationStart)) {
      activationStart = Math.max(0, entry.activationStart);
    }
    if (enabled.has("TTFB") && typeof entry.responseStart === "number" && Number.isFinite(entry.responseStart) && entry.responseStart >= 0) {
      latest.set("TTFB", Math.max(0, entry.responseStart - activationStart));
    }
  };

  const recordPaint = (entry: PerformanceEntry) => {
    if (
      enabled.has("FCP") &&
      entry.name === "first-contentful-paint" &&
      Number.isFinite(entry.startTime) &&
      entry.startTime < firstHiddenTime
    ) {
      latest.set("FCP", Math.max(0, entry.startTime - activationStart));
    }
  };

  const recordLcp = (entry: PerformanceEntry) => {
    if (
      enabled.has("LCP") &&
      Number.isFinite(entry.startTime) &&
      entry.startTime < firstHiddenTime
    ) {
      latest.set("LCP", Math.max(0, entry.startTime - activationStart));
    }
  };

  const recordLayoutShift = (entry: LayoutShiftEntry) => {
    if (!enabled.has("CLS")) return;
    if (entry.hadRecentInput || typeof entry.value !== "number" || !Number.isFinite(entry.value)) return;
    clsObserved = true;
    if (
      clsSessionValue > 0 &&
      entry.startTime - clsLastEntryTime < 1000 &&
      entry.startTime - clsSessionStart < 5000
    ) {
      clsSessionValue += entry.value;
    } else {
      clsSessionValue = entry.value;
      clsSessionStart = entry.startTime;
    }
    clsLastEntryTime = entry.startTime;
    if (clsSessionValue > clsMax) clsMax = clsSessionValue;
    latest.set("CLS", clsMax);
  };

  const recordInteraction = (entry: EventTimingEntry) => {
    if (!enabled.has("INP")) return;
    const id = entry.interactionId;
    if (!id || id <= 0 || typeof entry.duration !== "number" || !Number.isFinite(entry.duration)) return;
    if (id > highestInteractionId) {
      highestInteractionId = id;
      fallbackInteractionCount++;
    }
    const existing = interactionMap.get(id);
    if (existing) {
      if (entry.duration > existing.duration) {
        existing.duration = entry.duration;
        existing.path = currentPath();
      }
      return;
    }
    if (topInteractions.length < MAX_INTERACTIONS) {
      const record: InteractionRecord = { id, duration: entry.duration, path: currentPath() };
      topInteractions.push(record);
      interactionMap.set(id, record);
      return;
    }
    let minIdx = 0;
    for (let i = 1; i < topInteractions.length; i++) {
      if (topInteractions[i]!.duration < topInteractions[minIdx]!.duration) {
        minIdx = i;
      }
    }
    if (entry.duration > topInteractions[minIdx]!.duration) {
      interactionMap.delete(topInteractions[minIdx]!.id);
      const record: InteractionRecord = { id, duration: entry.duration, path: currentPath() };
      topInteractions[minIdx] = record;
      interactionMap.set(id, record);
    }
  };

  if (typeof performance !== "undefined" && typeof performance.getEntriesByType === "function") {
    try {
      const navEntries = performance.getEntriesByType("navigation") as NavigationTimingEntry[];
      if (navEntries[0]) recordNavigation(navEntries[0]);
      if (enabled.has("FCP")) {
        for (const entry of performance.getEntriesByType("paint")) recordPaint(entry);
      }
    } catch {
      // Ignore restricted performance APIs.
    }
  }

  if (enabled.has("TTFB") || enabled.has("FCP") || enabled.has("LCP")) {
    observe({ type: "navigation", buffered: true }, (entries) => {
      const first = entries[0] as NavigationTimingEntry | undefined;
      if (first) recordNavigation(first);
    });
  }

  if (enabled.has("FCP")) {
    observe({ type: "paint", buffered: true }, (entries) => {
      for (const entry of entries) recordPaint(entry);
    });
  }

  if (enabled.has("LCP")) {
    observe({ type: "largest-contentful-paint", buffered: true }, (entries) => {
      for (const entry of entries) recordLcp(entry);
    });
  }

  if (enabled.has("CLS")) {
    clsSupported = observe({ type: "layout-shift", buffered: true }, (entries) => {
      for (const raw of entries) recordLayoutShift(raw as LayoutShiftEntry);
    });
  }

  if (enabled.has("INP")) {
    const onEventEntries = (entries: readonly PerformanceEntry[]) => {
      for (const raw of entries) recordInteraction(raw as EventTimingEntry);
    };
    if (!observe({ type: "event", buffered: true, durationThreshold: 40 }, onEventEntries)) {
      observe({ type: "event", buffered: true }, onEventEntries);
    }
    observe({ type: "first-input", buffered: true }, onEventEntries);
  }

  const flush = () => {
    for (const po of observers) {
      try {
        // Drain queued records before flushing on pagehide/visibilitychange.
        const records = typeof po.takeRecords === "function" ? po.takeRecords() : [];
        for (const raw of records) {
          if (raw.entryType === "largest-contentful-paint") {
            recordLcp(raw);
          } else if (raw.entryType === "layout-shift") {
            recordLayoutShift(raw as LayoutShiftEntry);
          } else if (raw.entryType === "event" || raw.entryType === "first-input") {
            recordInteraction(raw as EventTimingEntry);
          } else if (raw.entryType === "paint") {
            recordPaint(raw);
          } else if (raw.entryType === "navigation") {
            recordNavigation(raw as NavigationTimingEntry);
          }
        }
      } catch {
        // Ignore observer errors during teardown.
      }
    }

    if (enabled.has("CLS") && !clsObserved && clsSupported && everVisible && !latest.has("CLS")) {
      latest.set("CLS", 0);
    }

    let inpPath = initialPath;
    if (enabled.has("INP") && topInteractions.length > 0) {
      // Sort once at flush rather than on every interaction entry.
      topInteractions.sort((a, b) => b.duration - a.duration);
      const perfCount =
        typeof performance !== "undefined"
          ? (performance as Performance & { interactionCount?: number }).interactionCount
          : undefined;
      const totalCount =
        typeof perfCount === "number" && Number.isFinite(perfCount) && perfCount > 0
          ? Math.max(perfCount, topInteractions.length)
          : Math.max(fallbackInteractionCount, topInteractions.length);
      // Google Web Vitals INP: ~98th percentile interaction duration.
      const idx = Math.min(topInteractions.length - 1, Math.floor(totalCount / 50));
      const chosen = topInteractions[idx]!;
      latest.set("INP", chosen.duration);
      inpPath = chosen.path;
    }

    for (const name of enabled) {
      if (reported.has(name)) continue;
      const rawValue = latest.get(name);
      if (rawValue === undefined || !Number.isFinite(rawValue)) continue;
      reported.add(name);
      const value = roundMetric(name, rawValue);
      const rating = rateWebVital(name, value);
      const path = name === "INP" ? inpPath : initialPath;
      try {
        options.onMetric?.({ name, value, rating, path });
      } catch {
        // Never allow callback errors to break metric reporting.
      }
      void tracker.track(eventName, {
        props: { metric: name, value, rating, path },
        interactive: false,
      });
    }
  };

  const onVisibilityChange = (event?: Event) => {
    if (document.visibilityState === "visible") {
      everVisible = true;
      return;
    }
    if (document.visibilityState === "hidden") {
      const eventTime =
        typeof event?.timeStamp === "number" && Number.isFinite(event.timeStamp)
          ? event.timeStamp
          : undefined;
      const perfNow =
        typeof performance !== "undefined" && typeof performance.now === "function"
          ? performance.now()
          : undefined;
      const hideTime = eventTime ?? perfNow;
      if (firstHiddenTime === Infinity && hideTime !== undefined) {
        firstHiddenTime = Math.max(0, hideTime);
      }
      flush();
      if (firstHiddenTime === Infinity) {
        firstHiddenTime = 0;
      }
    }
  };
  const onPageHide = () => {
    flush();
  };

  // Register in capture phase so vitals enqueue before transport bubble-phase unload flush.
  if (typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", onVisibilityChange, { capture: true });
  }
  if (typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", onPageHide, { capture: true });
  }

  return () => {
    for (const po of observers) {
      try { po.disconnect(); } catch { /* ignore */ }
    }
    observers.length = 0;
    if (typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", onVisibilityChange, { capture: true });
    }
    if (typeof window.removeEventListener === "function") {
      window.removeEventListener("pagehide", onPageHide, { capture: true });
    }
  };
}
