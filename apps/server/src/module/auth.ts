import { authEmailConfig } from "@evumi/auth/server";
import { Elysia } from "elysia";
import type { ServerServices } from "../services";
export function authModule({ auth, config }: ServerServices) {
  return new Elysia({ name: "evumi-auth", aot: false })
    .get("/public-config", () => ({ allowSignup: config.allowSignup, emailOtp: !!authEmailConfig(), selfTrackingDomain: process.env.SELF_TRACKING_DOMAIN || null }))
    // Elysia's method-specific web wildcard wins over an ALL route, even when
    // registered last. Register both Better Auth methods explicitly.
    .get("/auth/*", ({ request }) => auth.handler(request))
    .post("/auth/*", ({ request }) => auth.handler(request), {
      parse: () => ({}),
    });
}
