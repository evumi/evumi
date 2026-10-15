"use client";
import { createContext, useContext, useEffect, useRef, type ReactNode } from "react";
import type { PageviewOptions, Tracker } from "./index.js";
const TrackerContext = createContext<Tracker | null>(null);
export function EvumiProvider({ tracker, children }: { tracker: Tracker; children: ReactNode }) {
  return <TrackerContext.Provider value={tracker}>{children}</TrackerContext.Provider>;
}
export function useEvumi(): Tracker {
  const tracker = useContext(TrackerContext);
  if (!tracker) throw new Error("useEvumi requires EvumiProvider");
  return tracker;
}
export function usePageview(tracker: Tracker, options: PageviewOptions, enabled = true) {
  const props = useRef(options.props);
  props.current = options.props;
  useEffect(() => {
    if (enabled) void tracker.pageview({ ...options, props: props.current });
  }, [tracker, enabled, options.url, options.routeTemplate, options.navigationId]);
}
/** Put beneath your router; pass its concrete URL and matched route template. */
export function EvumiPageview(options: PageviewOptions) {
  usePageview(useEvumi(), options);
  return null;
}

/** @deprecated Pre-Evumi names, retained for existing local SDK consumers. */
export { EvumiProvider as MizuProvider, EvumiPageview as MizuPageview, useEvumi as useMizu };
