import { authEmailConfig, AUTH_CLIENT_IP_HEADER } from "@evumi/auth/server";
import { Elysia } from "elysia";
import { peerAddress } from "../services/identity";
import type { ServerServices } from "../services";
export function authModule({ auth, config, getPeer }: ServerServices) {
  // Better Auth rate limits by this header. Replace any client-supplied value with
  // the socket address, or the trusted proxy's address when TRUST_PROXY is set.
  const handle = (request: Request) => {
    const headers = new Headers(request.headers);
    headers.delete(AUTH_CLIENT_IP_HEADER);
    const ip = peerAddress(request, getPeer(request), config.trustProxy);
    if (ip !== "unknown") headers.set(AUTH_CLIENT_IP_HEADER, ip);
    return auth.handler(new Request(request, { headers }));
  };
  return new Elysia({ name: "evumi-auth", aot: false })
    .get("/public-config", () => ({ allowSignup: config.allowSignup, emailOtp: !!authEmailConfig(), selfTrackingDomain: process.env.SELF_TRACKING_DOMAIN || null }))
    // Elysia's method-specific web wildcard wins over an ALL route, even when
    // registered last. Register both Better Auth methods explicitly.
    .get("/auth/*", ({ request }) => handle(request))
    .post("/auth/*", ({ request }) => handle(request), {
      parse: () => ({}),
    });
}
