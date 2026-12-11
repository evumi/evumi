/**
 * Payment-provider revenue: contracts shared by the collector, the console and the SDK.
 * The core is provider-neutral; an adapter (Stripe first) turns a provider's signed webhook
 * into the normalized payments below.
 */
export const PAYMENT_PROVIDERS = ["stripe"] as const;
export type PaymentProvider = (typeof PAYMENT_PROVIDERS)[number];
export const isPaymentProvider = (value: unknown): value is PaymentProvider =>
  typeof value === "string" && (PAYMENT_PROVIDERS as readonly string[]).includes(value);

/**
 * Stripe snapshot event types the webhook turns into revenue; the endpoint should send exactly
 * these. Everything else is acknowledged and ignored, including payment_intent.succeeded,
 * charge.succeeded and invoice.payment_succeeded, which report money these already report.
 */
export const STRIPE_WEBHOOK_EVENT_TYPES = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "invoice.paid",
  "refund.created",
  "refund.updated",
  "refund.failed",
] as const;

/** What a payment is, independent of the provider's own vocabulary. */
export type PaymentKind = "one_time" | "subscription" | "renewal" | "invoice" | "refund" | "refund_reversal";

/** Event names written for provider payments. Refunds are their own event with a negative amount. */
export const PAYMENT_EVENT_NAMES = { payment: "Payment", renewal: "Renewal", refund: "Refund" } as const;
export const paymentEventName = (kind: PaymentKind) =>
  kind === "renewal" ? PAYMENT_EVENT_NAMES.renewal
    : kind === "refund" || kind === "refund_reversal" ? PAYMENT_EVENT_NAMES.refund
    : PAYMENT_EVENT_NAMES.payment;

/**
 * Source recorded for a payment no visit could be found for (no token, an expired one, a renewal
 * whose first payment was never attributed). It is a label, never mixed into "Direct / None".
 */
export const UNATTRIBUTED_PAYMENT_SOURCE = "Unattributed payment";

/** Token lifetime: it must reach the provider (as a checkout or invoice) within this window. */
export const PAYMENT_ATTRIBUTION_TTL_MS = 24 * 60 * 60 * 1000;
/** Tokens always start with this prefix; the rest is base64url, so it fits `client_reference_id`. */
export const PAYMENT_ATTRIBUTION_PREFIX = "ev1_";
/** Provider metadata key carrying the token when `client_reference_id` is taken or unavailable. */
export const PAYMENT_ATTRIBUTION_METADATA_KEY = "evumi_attribution";
export const PAYMENT_ATTRIBUTION_PATH = "/api/payments/attribution";

/** Why a webhook delivery ended the way it did. Stored as counts; payloads are never kept. */
export const PAYMENT_DELIVERY_OUTCOMES = [
  "accepted_attributed",
  "accepted_inherited",
  "accepted_unattributed",
  "duplicate",
  "ignored_event_type",
  "ignored_test_mode",
  "ignored_paused",
  "ignored_not_paid",
  "ignored_zero_amount",
  "rejected_signature",
  "rejected_timestamp",
  "rejected_payload",
  "failed_queue",
] as const;
export type PaymentDeliveryOutcome = (typeof PAYMENT_DELIVERY_OUTCOMES)[number];

export type PaymentDeliveryCount = { outcome: PaymentDeliveryOutcome; count: number; lastAt: number };
export type PaymentConnectionStatus = {
  provider: PaymentProvider;
  connected: boolean;
  /** Present once connected. Contains the unguessable per-site id; treat it as a credential. */
  webhookUrl: string | null;
  /** Redacted tail of the stored signing secret, for telling two secrets apart. */
  secretHint: string | null;
  /** A rotated-out secret still accepted until this time (UTC ms), or null. */
  previousSecretUntil: number | null;
  acceptTestEvents: boolean;
  connectedAt: number | null;
  rotatedAt: number | null;
  lastReceivedAt: number | null;
  lastOutcome: PaymentDeliveryOutcome | null;
  /** Delivery outcomes over the last 7 days, most frequent first. */
  recent: PaymentDeliveryCount[];
};
export type PaymentSettings = {
  /** False when TOKEN_ENCRYPTION_KEY is missing: a signing secret cannot be stored safely. */
  canSave: boolean;
  canManage: boolean;
  /** The site's identity mode, so the console can show the matching SDK call. */
  visitorIdentity: "cookieless" | "browser";
  clientRevenue: boolean;
  connections: PaymentConnectionStatus[];
};

/** What an SDK hands to the provider so the webhook can name the visit that started checkout. */
export type PaymentAttribution = {
  token: string;
  /** Token expiry (UTC ms). Create the checkout before it. */
  expiresAt: number;
  /** Stripe: pass as `client_reference_id` (Checkout Sessions and Payment Link URLs). */
  clientReferenceId: string;
  /** Stripe: merge into `metadata` and, for subscriptions, `subscription_data.metadata`. */
  metadata: Record<typeof PAYMENT_ATTRIBUTION_METADATA_KEY, string>;
};
export const paymentAttribution = (token: string, expiresAt: number): PaymentAttribution => ({
  token,
  expiresAt,
  clientReferenceId: token,
  metadata: { [PAYMENT_ATTRIBUTION_METADATA_KEY]: token },
});

// Stripe documents these as zero-decimal (docs.stripe.com/currencies#zero-decimal). UGX is on that
// list too, but its documented special case keeps the two-decimal representation (500 = 5 UGX),
// as does ISK, so both use the default divisor.
const ZERO_DECIMAL = new Set(["BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "VND", "VUV", "XAF", "XOF", "XPF"]);
// ISO 4217 currencies with three minor digits.
const THREE_DECIMAL = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);

/** Decimal digits a provider's integer minor-unit amount carries for a currency. */
export function minorUnitDigits(currency: string): 0 | 2 | 3 {
  const code = currency.trim().toUpperCase();
  return ZERO_DECIMAL.has(code) ? 0 : THREE_DECIMAL.has(code) ? 3 : 2;
}

/**
 * An integer amount in the currency's smallest unit as the exact decimal string events carry
 * (at most 15 integer digits and 3 decimals). Returns null for anything that is not a safe integer.
 */
export function minorUnitsToDecimal(amount: unknown, currency: string): string | null {
  if (typeof amount !== "number" || !Number.isSafeInteger(amount)) return null;
  const digits = minorUnitDigits(currency);
  const negative = amount < 0;
  const text = String(Math.abs(amount));
  const whole = digits ? text.slice(0, -digits) || "0" : text;
  if (whole.length > 15) return null;
  const fraction = digits ? text.slice(-digits).padStart(digits, "0") : "";
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}
