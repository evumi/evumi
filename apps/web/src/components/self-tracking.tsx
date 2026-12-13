import { useEffect, useMemo, useRef } from "react";
import { useRouterState } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { createTracker } from "@evumi/tracker";
import { api } from "../lib/api";
import { isPublicSelfTrackingPath, normalizeTrackingHostname, selfTrackingPageview, selfTrackingPath } from "../lib/self-tracking";

// Opt-in dogfooding through the same public SDK customers use. Public marketing/docs
// entries keep standard referrer/campaign attribution; private/tenant routes strip
// account, tenant, share, email, OAuth, search and referrer details.
export function SelfTracking() {
  const config = useQuery({ queryKey: ["public-config"], queryFn: () => api<{ selfTrackingDomain: string | null }>("/api/public-config"), staleTime: 10 * 60_000 });
  const location = useRouterState({ select: state => state.location });
  const initialEntryPublic = useRef<boolean | null>(null);
  if (initialEntryPublic.current === null) {
    initialEntryPublic.current = isPublicSelfTrackingPath(selfTrackingPath(location.pathname));
  }
  const domain = config.data?.selfTrackingDomain;
  const tracker = useMemo(() => {
    if (typeof window === "undefined" || !domain || normalizeTrackingHostname(window.location.hostname) !== normalizeTrackingHostname(domain)) return null;
    try {
      return createTracker({ domain, apiHost: window.location.origin, identity: "cookieless" });
    } catch {
      return null;
    }
  }, [domain]);
  const page = typeof window !== "undefined"
    ? selfTrackingPageview(window.location.origin, location.pathname, location.searchStr, initialEntryPublic.current)
    : null;
  useEffect(() => {
    if (tracker && page) void tracker.pageview(page);
  }, [tracker, page?.url, page?.routeTemplate, page?.captureReferrer]);
  return null;
}
