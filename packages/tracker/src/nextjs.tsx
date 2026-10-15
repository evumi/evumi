"use client";
import { Suspense } from "react";
import { usePathname, useSearchParams } from "next/navigation.js";
import { usePageview } from "./react.js";
import type { Tracker } from "./index.js";
export interface EvumiNextProps { tracker: Tracker; routeTemplate?: string; }
function Observer({ tracker, routeTemplate }: EvumiNextProps) {
  const pathname = usePathname();
  const search = useSearchParams()?.toString();
  const url = pathname ? pathname + (search ? `?${search}` : "") : undefined;
  usePageview(tracker, { url, routeTemplate }, !!pathname);
  return null;
}
/** App Router: provide routePatterns in createTracker, or routeTemplate here. */
export function EvumiNext(props: EvumiNextProps) {
  return <Suspense fallback={null}><Observer {...props} /></Suspense>;
}

/** @deprecated Pre-Evumi names, retained for existing local SDK consumers. */
export { EvumiNext as MizuNext };
/** @deprecated Use EvumiNextProps. */
export type MizuNextProps = EvumiNextProps;
