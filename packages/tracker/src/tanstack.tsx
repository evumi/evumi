"use client";
import { useRouterState } from "@tanstack/react-router";
import { usePageview } from "./react.js";
import type { Tracker } from "./index.js";
/** Mount once below RouterProvider (for example in the root route component). */
export function EvumiTanStack({ tracker }: { tracker: Tracker }) {
  const navigation = useRouterState({ select: (state) => ({
    url: state.resolvedLocation?.href,
    template: state.matches[state.matches.length - 1]?.fullPath,
    ready: state.status === "idle" && state.matches.every((match) => match.status === "success"),
    key: state.resolvedLocation?.state.__TSR_key,
  }) });
  usePageview(tracker, { url: navigation.url, routeTemplate: navigation.template, navigationId: navigation.key }, navigation.ready && !!navigation.url);
  return null;
}

/** @deprecated Pre-Evumi names, retained for existing local SDK consumers. */
export { EvumiTanStack as MizuTanStack };
