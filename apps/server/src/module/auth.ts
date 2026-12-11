import { authEmailConfig } from "@evumi/auth/server";
import { normalizeDomain } from "@evumi/shared";
import { Elysia } from "elysia";
import { trustedAuthHeaders } from "../services/auth-request";
import type { ServerServices } from "../services";

export function selfTrackingDomainFromEnv(raw = process.env.SELF_TRACKING_DOMAIN): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) return null;
      return normalizeDomain(url.hostname) || null;
    } catch {
      return null;
    }
  }
  const host = trimmed.replace(/\/+$/, "");
  if (!host || /[\s/,@?#]/.test(host)) return null;
  return normalizeDomain(host) || null;
}

export function authModule(services: ServerServices) {
  const { auth, config } = services;
  const handle = (request: Request) =>
    auth.handler(new Request(request, { headers: trustedAuthHeaders(request, services) }));
  return new Elysia({ name: "evumi-auth", aot: false })
    .get("/public-config", async () => ({ allowSignup: config.allowSignup, emailOtp: !!authEmailConfig(), selfTrackingDomain: selfTrackingDomainFromEnv(),
      // The button label and policy only: never the issuer, client or secret. `only` hides password and email-code sign-in.
      sso: auth.sso.config ? { name: auth.sso.config.name, only: auth.sso.config.only, available: await auth.sso.ready() } : null }))
    // Elysia's method-specific web wildcard wins over an ALL route, even when
    // registered last. Register both Better Auth methods explicitly.
    .get("/auth/*", ({ request }) => handle(request))
    .post("/auth/*", ({ request }) => handle(request), {
      parse: () => ({}),
    });
}
