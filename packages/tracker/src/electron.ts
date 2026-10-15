import { createTrackerRuntime, type Tracker, type TrackerOptions } from "./core.js";

export type ElectronTrackerOptions = Omit<TrackerOptions,
  "captureOnLocalhost" | "outboundLinks" | "fileDownloads" | "formSubmissions"> & {
  /** Read #/path (or #!/path) as the route. Defaults to true. */
  hashRouting?: boolean;
};

/** Pure URL mapping. File directory names, file queries and referrers are never collected. */
export function electronPageUrl(url: string, domain: string, hashRouting = true): string {
  const origin = new URL(`https://${domain}`);
  if (origin.pathname !== "/" || origin.search || origin.hash || origin.username || origin.password)
    throw new Error("Use the registered site domain, without a path or credentials");
  const actual = new URL(url, origin);
  const hash = actual.hash.replace(/^#!?/, "");
  // A hash route is an application path, never a network-path reference.
  if (hashRouting && /^\/(?![\/\\])/.test(hash)) {
    const route = new URL(hash, origin);
    return origin.origin + route.pathname + route.search;
  }
  if (actual.protocol === "file:") return origin.origin + "/";
  if (["data:", "blob:", "javascript:", "about:"].includes(actual.protocol))
    throw new Error("Use an explicit application page path for this renderer URL");
  return origin.origin + actual.pathname + actual.search;
}

/** Renderer only. No Electron/Node imports, IPC bridge, cookies or hardware identifiers. */
export function createElectronTracker(options: ElectronTrackerOptions): Tracker {
  electronPageUrl("/", options.domain, options.hashRouting);
  return createTrackerRuntime({ ...options, captureOnLocalhost: true,
    outboundLinks: false, fileDownloads: false, formSubmissions: false,
  }, {
    key: `electron:${options.hashRouting !== false}`,
    resolveUrl: url => electronPageUrl(url, options.domain, options.hashRouting),
    omitReferrer: true,
  });
}

/** For a plain hash router. Do not also mount a framework pageview adapter. */
export function installElectronHashRouter(tracker: Tracker): () => void {
  if (typeof window === "undefined") return () => {};
  const trackPage = () => { void tracker.pageview(); };
  window.addEventListener("hashchange", trackPage);
  trackPage();
  return () => window.removeEventListener("hashchange", trackPage);
}
