import { Elysia } from "elysia";
import type { ServerServices } from "../services";

export function healthModule(services: ServerServices) {
  const { queue, analytics } = services;
  return new Elysia({ name: "evumi-health", prefix: "/health", aot: false })

    .get("/live", () => ({ status: "ok", service: "evumi", version: "0.1.0" }))
    .get("/ready", async ({ set }) => {
      try {
        await queue.health();
        await analytics("/health");
        return { status: "ready" };
      } catch {
        set.status = 503;
        return { status: "not-ready" };
      }
    });
}
