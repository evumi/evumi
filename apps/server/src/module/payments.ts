import { Elysia } from "elysia";
import { eventHeaders } from "../constants";
import { parseJsonBody } from "../middleware/json-body";
import { authPlugin } from "../plugins/auth";
import type { ServerServices } from "../services";
import { PaymentService } from "../services/payments";

/**
 * Payment-provider revenue.
 *
 * Public routes (no session, no JSON parser: each handler reads the request stream once):
 * - POST /payments/webhook/:provider/:id — a provider's signed webhook. The signature is checked
 *   on the raw bytes before anything parses them.
 * - POST /payments/attribution — issues an attribution token to the visitor who asks, from any
 *   origin and without credentials, like /api/event.
 *
 * Session routes manage a site's connections; team owners and administrators only.
 */
export function paymentsModule(services: ServerServices, payments = new PaymentService(services)) {
  const open = new Elysia({ name: "evumi-payments-public", prefix: "/payments", aot: false })
    .post(
      "/webhook/:provider/:publicId",
      ({ request, params }) => payments.webhook(params.provider, params.publicId, request),
      { parse: () => ({}) },
    )
    .options("/attribution", () => new Response(null, { status: 204, headers: eventHeaders }))
    .post(
      "/attribution",
      async ({ request }) => {
        const result = await payments.attribution(request);
        return Response.json(result.body, {
          status: result.status,
          headers: { ...eventHeaders, ...(result.retryAfter ? { "retry-after": String(result.retryAfter) } : {}) },
        });
      },
      { parse: () => ({}) },
    );
  const managed = new Elysia({ name: "evumi-payments", prefix: "/sites/:id/payments", aot: false })
    .use(authPlugin(services.auth))
    .guard({ auth: true })
    .onParse(parseJsonBody)
    .get("", ({ user, params }) => payments.settings(user.id, params.id))
    .put("/:provider", ({ user, params, body }) => payments.save(user.id, params.id, params.provider, body))
    .delete("/:provider", ({ user, params }) => payments.disconnect(user.id, params.id, params.provider));
  return new Elysia({ name: "evumi-payments-routes", aot: false }).use(open).use(managed);
}
