import { useEffect, useMemo } from "react";
import { useRouterState } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { createTracker } from "@evumi/tracker";
import { api } from "../lib/api";
import { selfTrackingPath } from "../lib/self-tracking";

// Opt-in dogfooding through the same public SDK customers use. No account,
// tenant, email, OAuth parameters or arbitrary search values enter the payload.
export function SelfTracking() {
  const config = useQuery({ queryKey: ["public-config"], queryFn: () => api<{ selfTrackingDomain: string | null }>("/api/public-config") });
  const location = useRouterState({ select: state => state.location });
  const domain = config.data?.selfTrackingDomain;
  const tracker = useMemo(() => typeof window !== "undefined" && domain && window.location.hostname === domain
    ? createTracker({ domain, apiHost: window.location.origin, includeSearchParams: [], captureReferrer: false, identity: "cookieless" }) : null, [domain]);
  const view = new URLSearchParams(location.searchStr).get("view") || "overview";
  const safeView = ["settings", "pages", "events", "sessions", "realtime", "seo", "bots"].includes(view) ? view : "overview";
  const path = new URLSearchParams(location.searchStr).has("view") ? null : selfTrackingPath(location.pathname, safeView);
  useEffect(() => {
    if (tracker && path) void tracker.pageview({ url: window.location.origin + path, routeTemplate: path, navigationId: location.pathname + ":" + safeView });
  }, [tracker, path, location.pathname, safeView]);
  return null;
}
