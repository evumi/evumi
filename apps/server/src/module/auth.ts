import { authEmailConfig } from "@evumi/auth/server";
import { Elysia } from "elysia";
import { trustedAuthHeaders } from "../services/auth-request";
import type { ServerServices } from "../services";
export function authModule(services: ServerServices) {
  const { auth, config } = services;
  const handle = (request: Request) =>
    auth.handler(new Request(request, { headers: trustedAuthHeaders(request, services) }));
  return new Elysia({ name: "evumi-auth", aot: false })
    .get("/public-config", () => ({ allowSignup: config.allowSignup, emailOtp: !!authEmailConfig(), selfTrackingDomain: process.env.SELF_TRACKING_DOMAIN || null }))
    // Elysia's method-specific web wildcard wins over an ALL route, even when
    // registered last. Register both Better Auth methods explicitly.
    .get("/auth/*", ({ request }) => handle(request))
    .post("/auth/*", ({ request }) => handle(request), {
      parse: () => ({}),
    });
}
