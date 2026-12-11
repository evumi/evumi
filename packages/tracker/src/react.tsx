"use client";
import { Component, createContext, useContext, useEffect, useRef, type ErrorInfo, type ReactNode } from "react";
import type { PageviewOptions, Properties, Tracker } from "./index.js";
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

export interface EvumiErrorBoundaryProps {
  /** Defaults to the tracker of the nearest EvumiProvider. */
  tracker?: Pick<Tracker, "captureException">;
  /** Shown instead of the children after an error. Without it the boundary renders nothing. */
  fallback?: ReactNode | ((error: unknown, reset: () => void) => ReactNode);
  /** Extra non-personal properties for the error event, e.g. { area: "checkout" }. */
  props?: Properties;
  onError?: (error: unknown, info: ErrorInfo) => void;
  children?: ReactNode;
}
/**
 * React error boundary that reports the render error it catches as a "JavaScript Error"
 * event (source "boundary") and shows `fallback`. Reporting never throws into the app.
 */
export class EvumiErrorBoundary extends Component<EvumiErrorBoundaryProps, { error: unknown; failed: boolean }> {
  static contextType = TrackerContext;
  declare context: Tracker | null;
  state = { error: undefined as unknown, failed: false };
  static getDerivedStateFromError(error: unknown) { return { error, failed: true }; }
  componentDidCatch(error: unknown, info: ErrorInfo) {
    try { void (this.props.tracker ?? this.context)?.captureException(error, { source: "boundary", props: this.props.props }); } catch { /* Analytics must not break the fallback. */ }
    try { this.props.onError?.(error, info); } catch { /* A host callback must not break the fallback. */ }
  }
  reset = () => this.setState({ error: undefined, failed: false });
  render() {
    if (!this.state.failed) return this.props.children;
    const { fallback } = this.props;
    return typeof fallback === "function" ? fallback(this.state.error, this.reset) : fallback ?? null;
  }
}

/** @deprecated Pre-Evumi names, retained for existing local SDK consumers. */
export { EvumiProvider as MizuProvider, EvumiPageview as MizuPageview, useEvumi as useMizu };
