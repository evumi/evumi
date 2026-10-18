import { Elysia } from "elysia";
import type { ServerServices } from "../services";
import { version } from "../../../../package.json";

export function healthModule(services: ServerServices) {
  const { queue, analytics, classifier } = services;
  return new Elysia({ name: "evumi-health", prefix: "/health", aot: false })

    .get("/live", () => ({ status: "ok", service: "evumi", version }))
    .get("/ready", async ({ set }) => {
      try {
        await queue.health();
        // Counts of events counted as unclassified since start; contains no request data.
        return { status: "ready", geolocation: process.env.IP_GEOLOCATION_DB ? "configured" : "disabled", uaClassifier: classifier.stats() };
      } catch {
        set.status = 503;
        return { status: "not-ready" };
      }
    })
    .get('/reports', async ({ set }) => {
      try { await analytics('/health'); return { status: 'ready' }; }
      catch { set.status = 503; return { status: 'unavailable' }; }
    });
}
