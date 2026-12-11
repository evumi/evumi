import { createHmac, timingSafeEqual } from "node:crypto";
import { HttpError, PAYMENT_ATTRIBUTION_METADATA_KEY, type PaymentKind } from "@evumi/shared";
import { looksLikeAttributionToken } from "./attribution-token";
import type { PaymentContext, PaymentProviderAdapter, ProviderEvent, SignatureCheck } from "./provider";

/** Stripe's libraries default to five minutes between the signed timestamp and now. */
export const STRIPE_TOLERANCE_SECONDS = 300;

type Json = Record<string, unknown>;
const record = (value: unknown): Json | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined;
const text = (value: unknown, max = 255) => (typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined);
/** An object reference: an id, or the expanded object carrying one. */
const reference = (value: unknown) => text(value) ?? text(record(value)?.id);
const seconds = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value < 1e11 ? value * 1000 : undefined;
const malformed = (): never => {
  throw new HttpError(400, "Unsupported webhook payload");
};
const tokens = (...values: unknown[]) => [...new Set(values.filter(looksLikeAttributionToken))];
const refs = (...values: (string | false | undefined)[]) => values.filter((value): value is string => !!value);

/**
 * Verifies a `Stripe-Signature` header as Stripe documents it (docs.stripe.com/webhooks,
 * "Verify webhook signatures manually"): the header is a comma-separated list of `t=<timestamp>`
 * and one or more `v1=<hex>` entries; other entries (`v0`, debug metadata) are ignored. The signed
 * payload is `<t>.<raw body>`, the expected signature its HMAC-SHA256 under the endpoint's signing
 * secret. A delivery is valid when any `v1` matches any active secret (Stripe sends one per secret
 * while a secret is being rolled) and the timestamp is within tolerance.
 */
export function verifyStripeSignature(
  rawBody: Buffer,
  header: string | null,
  secrets: string[],
  now: number,
  toleranceSeconds = STRIPE_TOLERANCE_SECONDS,
): SignatureCheck {
  if (!header || header.length > 4096 || !secrets.length) return { ok: false, reason: "signature" };
  let timestamp: string | undefined;
  const signatures: Buffer[] = [];
  for (const entry of header.split(",")) {
    const at = entry.indexOf("=");
    if (at < 0) continue;
    const name = entry.slice(0, at).trim(), value = entry.slice(at + 1).trim();
    if (name === "t" && /^\d{1,12}$/.test(value)) timestamp ??= value;
    else if (name === "v1" && /^[0-9a-f]{64}$/.test(value) && signatures.length < 8) signatures.push(Buffer.from(value, "hex"));
  }
  if (!timestamp || !signatures.length) return { ok: false, reason: "signature" };
  let matched = false;
  for (const secret of secrets) {
    const expected = createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest();
    // Every candidate is compared; nothing returns early on the first match or mismatch.
    for (const signature of signatures) matched = timingSafeEqual(expected, signature) || matched;
  }
  if (!matched) return { ok: false, reason: "signature" };
  if (Math.abs(Math.floor(now / 1000) - Number(timestamp)) > toleranceSeconds) return { ok: false, reason: "timestamp" };
  return { ok: true };
}

/** Invoices of an existing subscription. Anything else on an invoice is a first or one-off payment. */
const renewalReasons = new Set(["subscription_cycle", "subscription_update", "subscription_threshold", "subscription"]);

function checkoutSession(session: Json, created: number): Pick<ProviderEvent, "payment" | "ignored" | "bind"> {
  const id = text(session.id) ?? malformed();
  if (session.mode !== "payment" && session.mode !== "subscription") return { payment: null, ignored: "ignored_event_type" };
  const invoice = reference(session.invoice);
  const paymentIntent = reference(session.payment_intent);
  const context: PaymentContext = {
    tokens: tokens(session.client_reference_id, record(session.metadata)?.[PAYMENT_ATTRIBUTION_METADATA_KEY]),
    refs: refs(
      reference(session.subscription) && `subscription:${reference(session.subscription)}`,
      paymentIntent && `payment_intent:${paymentIntent}`,
      invoice && `invoice:${invoice}`,
    ),
    startedAt: seconds(session.created) ?? created,
  };
  // An unpaid session (a delayed payment method, a trial) still says who started it.
  if (session.payment_status !== "paid") return { payment: null, ignored: "ignored_not_paid", bind: context };
  const amount = session.amount_total, currency = text(session.currency, 3);
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0 || !currency)
    return { payment: null, ignored: "ignored_zero_amount", bind: context };
  return {
    payment: {
      ...context,
      kind: session.mode === "subscription" ? "subscription" : "one_time",
      // A session that produced an invoice is also reported by invoice.paid: both share the invoice's identity.
      key: invoice ? `invoice:${invoice}` : `checkout:${id}`,
      amountMinor: amount,
      currency,
      occurredAt: created,
    },
  };
}

function invoice(invoice: Json, created: number): Pick<ProviderEvent, "payment" | "ignored" | "bind"> {
  const id = text(invoice.id) ?? malformed();
  // API versions from 2025-03-31 nest the subscription under `parent`; earlier ones keep it top-level.
  const parent = record(record(invoice.parent)?.subscription_details);
  const legacy = record(invoice.subscription_details);
  const subscription = reference(parent?.subscription) ?? reference(invoice.subscription);
  const context: PaymentContext = {
    tokens: tokens(
      record(parent?.metadata)?.[PAYMENT_ATTRIBUTION_METADATA_KEY],
      record(legacy?.metadata)?.[PAYMENT_ATTRIBUTION_METADATA_KEY],
      record(invoice.metadata)?.[PAYMENT_ATTRIBUTION_METADATA_KEY],
    ),
    refs: refs(
      subscription && `subscription:${subscription}`,
      `invoice:${id}`,
      reference(invoice.payment_intent) && `payment_intent:${reference(invoice.payment_intent)}`,
      reference(invoice.charge) && `charge:${reference(invoice.charge)}`,
    ),
    startedAt: seconds(invoice.created) ?? created,
  };
  const amount = invoice.amount_paid, currency = text(invoice.currency, 3);
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0 || !currency)
    return { payment: null, ignored: "ignored_zero_amount", bind: context };
  const reason = text(invoice.billing_reason);
  const kind: PaymentKind = reason && renewalReasons.has(reason) ? "renewal" : reason === "subscription_create" ? "subscription" : "invoice";
  return { payment: { ...context, kind, key: `invoice:${id}`, amountMinor: amount, currency, occurredAt: created } };
}

function refund(refund: Json, created: number): Pick<ProviderEvent, "payment" | "ignored" | "bind"> {
  const id = text(refund.id) ?? malformed();
  const amount = refund.amount, currency = text(refund.currency, 3);
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0 || !currency) return { payment: null, ignored: "ignored_zero_amount" };
  const context: PaymentContext = {
    tokens: [],
    refs: refs(
      reference(refund.payment_intent) && `payment_intent:${reference(refund.payment_intent)}`,
      reference(refund.charge) && `charge:${reference(refund.charge)}`,
    ),
    startedAt: seconds(refund.created) ?? created,
  };
  // A refund waiting on customer/bank action has not moved money yet.
  if (refund.status === "requires_action") return { payment: null, ignored: "ignored_not_paid" };
  // A refund that failed or was canceled gives the money back to the merchant: undo it, if it was counted.
  if (refund.status === "failed" || refund.status === "canceled")
    return { payment: { ...context, kind: "refund_reversal", key: `refund_reversal:${id}`, requiresKey: `refund:${id}`, amountMinor: amount, currency, occurredAt: created } };
  return { payment: { ...context, kind: "refund", key: `refund:${id}`, blockedByKey: `refund_reversal:${id}`, amountMinor: -amount, currency, occurredAt: created } };
}

export const stripeAdapter: PaymentProviderAdapter = {
  id: "stripe",
  maxBodyBytes: 512 * 1024,
  secretProblem(secret) {
    if (/^(sk|rk|pk)_/.test(secret)) return "That is a Stripe API key. Paste the webhook signing secret (it starts with whsec_); Evumi never needs an API key.";
    return /^whsec_[A-Za-z0-9+/=_-]{16,250}$/.test(secret) ? null : "A Stripe webhook signing secret starts with whsec_";
  },
  verify: (rawBody, headers, secrets, now) => verifyStripeSignature(rawBody, headers.get("stripe-signature"), secrets, now),
  parse(payload) {
    const event = record(payload) ?? malformed();
    const id = text(event.id) ?? malformed();
    const base = { id, livemode: event.livemode === true };
    const type = text(event.type), object = record(record(event.data)?.object);
    // A thin event (object "v2.core.event") or a type without a snapshot object has nothing to map.
    if (event.object !== "event" || !type || !object) return { ...base, payment: null, ignored: "ignored_event_type" };
    const created = seconds(event.created) ?? malformed();
    if ((type === "checkout.session.completed" || type === "checkout.session.async_payment_succeeded") && object.object === "checkout.session")
      return { ...base, ...checkoutSession(object, created) };
    if (type === "invoice.paid" && object.object === "invoice") return { ...base, ...invoice(object, created) };
    if ((type === "refund.created" || type === "refund.updated" || type === "refund.failed") && object.object === "refund")
      return { ...base, ...refund(object, created) };
    return { ...base, payment: null, ignored: "ignored_event_type" };
  },
};
