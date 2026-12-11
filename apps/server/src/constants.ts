export const API_PREFIX = "/api";
export const eventHeaders = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "Content-Type",
  "cache-control": "no-store",
  "access-control-expose-headers": "X-Plausible-Dropped, Retry-After",
};

export function isEventPath(path: string) {
  return path === "/api/event" || path === "/api/event/";
}

/** Public like event collection: any origin, no credentials. Issues payment attribution tokens. */
export function isPaymentAttributionPath(path: string) {
  return path === "/api/payments/attribution" || path === "/api/payments/attribution/";
}
/** Called by payment providers' servers, never by a browser. */
export function isPaymentWebhookPath(path: string) {
  return path.startsWith("/api/payments/webhook/");
}
