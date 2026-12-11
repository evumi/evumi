/**
 * Payment attribution: one call that returns what to hand a payment provider (Stripe first) so
 * the provider's webhook can tell Evumi which visit started the checkout. Shared by the browser
 * tracker and the Server SDK; no browser globals at module scope.
 */
export interface PaymentAttribution {
  /** Opaque, signed by your Evumi server for this visitor and site. Holds no IP address or User-Agent. */
  token: string;
  /** Expiry (UTC ms): create the checkout before it. Tokens last 24 hours. */
  expiresAt: number;
  /** Stripe: `client_reference_id` of a Checkout Session, or of a Payment Link URL. */
  clientReferenceId: string;
  /** Stripe: merge into `metadata` and, for subscriptions, `subscription_data.metadata`. */
  metadata: { evumi_attribution: string };
}

export const PAYMENT_ATTRIBUTION_PATH = "/api/payments/attribution";

export interface PaymentAttributionRequest {
  /** Full URL of the token endpoint: `<apiHost>/api/payments/attribution`. */
  endpoint: string;
  domain: string;
  /** The page the visitor is on; decides the hostname partition exactly as an event from it would. */
  url?: string;
  /** The anonymous browser ID, on sites that use it. */
  browserId?: string | null;
  /** Server SDK only: the visitor's own User-Agent and address, forwarded as for a server event. */
  headers?: Record<string, string>;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

/**
 * Asks the Evumi server for a token. Resolves null when none can be had (payments not connected
 * for the site, the server unreachable, a timeout): checkout must never wait on or fail because
 * of analytics, and a payment without a token is still counted, as unattributed revenue.
 */
export async function requestPaymentAttribution(input: PaymentAttributionRequest): Promise<PaymentAttribution | null> {
  const fetchImpl = input.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return null;
  const controller = typeof AbortController === "function" ? new AbortController() : undefined;
  const timer = setTimeout(() => controller?.abort(), input.timeoutMs ?? 3000);
  try {
    const response = await fetchImpl(input.endpoint, {
      method: "POST",
      // text/plain keeps the browser request "simple": no preflight, like event collection.
      headers: { "content-type": "text/plain", ...input.headers },
      body: JSON.stringify({ d: input.domain, ...(input.url ? { u: input.url } : {}), ...(input.browserId ? { evumi_id: input.browserId } : {}) }),
      credentials: "omit",
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { token?: unknown; expiresAt?: unknown };
    if (typeof body.token !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(body.token) || typeof body.expiresAt !== "number") return null;
    return { token: body.token, expiresAt: body.expiresAt, clientReferenceId: body.token, metadata: { evumi_attribution: body.token } };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The token endpoint next to the event endpoint of an `apiHost` (origin or subpath prefix). */
export function paymentAttributionEndpoint(hostOrigin: string, basePath: string) {
  return new URL(`${basePath}${PAYMENT_ATTRIBUTION_PATH}`, hostOrigin).href;
}

/**
 * A Stripe Payment Link with the visitor's token as `client_reference_id`. Returns the link
 * unchanged without a token, so it always works.
 */
export function withPaymentAttribution(paymentLink: string, attribution: Pick<PaymentAttribution, "clientReferenceId"> | null | undefined): string {
  if (!attribution) return paymentLink;
  const url = new URL(paymentLink);
  url.searchParams.set("client_reference_id", attribution.clientReferenceId);
  return url.href;
}
