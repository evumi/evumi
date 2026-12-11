import { Elysia } from "elysia";
import type { ServerServices } from "../services";
import { readiness, type ReadinessOptions } from "../services/readiness";
import { parseGeoHeaderSources } from "../services/geoip";
import { trustedProxiesFromEnv } from "../services/trusted-proxies";
import { version } from "../../../../package.json";
import { aiStatus } from "@evumi/shared/ai";

export function healthModule(services: ServerServices, options: Pick<ReadinessOptions, "deadlineMs" | "log"> = {}) {
  const { queue, analytics, classifier } = services;
  const ready = readiness({ role: "app", queue, ...options });
  const geolocationHeaders = parseGeoHeaderSources(process.env.GEO_HEADERS);
  const trusted = trustedProxiesFromEnv();
  // Configuration only, never the ranges themselves: keywords and how many explicit entries.
  const trustedProxies = trusted ? { keywords: trusted.keywords, customRanges: trusted.customRanges } : null;
  return new Elysia({ name: "evumi-health", prefix: "/health", aot: false })

    .get("/live", () => ({ status: "ok", service: "evumi", version }))
    .get("/ready", async ({ set }) => {
      const result = await ready();
      // Counts of events counted as unclassified since start; contains no request data.
      // Whether single sign-on is configured and its provider usable; no issuer, client or secret.
      const sso = services.auth?.sso.config ? { configured: true, ready: await services.auth.sso.ready(), only: services.auth.sso.config.only } : { configured: false };
      // Whether the AI assistant is configured and with which provider and model; never a key or endpoint.
      const ai = aiStatus(services.ai?.config);
      if (result.ready) return { status: "ready", sso, ai, geolocation: process.env.IP_GEOLOCATION_DB ? "configured" : "disabled", geolocationHeaders, trustedProxies, uaClassifier: classifier.stats() };
      set.status = 503;
      return { status: "not-ready", reason: result.reason };
    })
    .get('/reports', async ({ set }) => {
      try { await analytics('/health'); return { status: 'ready' }; }
      catch { set.status = 503; return { status: 'unavailable' }; }
    });
}
