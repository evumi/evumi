"use client";
import { useRouter } from "next/router.js";
import { usePageview } from "../react.js";
import type { Tracker } from "../index.js";
/** Pages Router exposes the original /products/[id] route via pathname. */
export function EvumiNextPages({ tracker }: { tracker: Tracker }) {
  const router = useRouter();
  usePageview(tracker, { url: router.asPath, routeTemplate: router.pathname }, router.isReady);
  return null;
}

/** @deprecated Pre-Evumi names, retained for existing local SDK consumers. */
export { EvumiNextPages as MizuNextPages };
