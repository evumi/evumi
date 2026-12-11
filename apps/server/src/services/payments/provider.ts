import type { PaymentDeliveryOutcome, PaymentKind, PaymentProvider } from "@evumi/shared";

/**
 * What a payment provider must supply. Everything after an adapter is provider-neutral:
 * idempotency, attribution, the revenue event, delivery outcomes. Paddle, Lemon Squeezy and Polar
 * can be added as further adapters without touching that core.
 */
export interface PaymentProviderAdapter {
  readonly id: PaymentProvider;
  /** Largest request body read before giving up; the signature is checked on these exact bytes. */
  readonly maxBodyBytes: number;
  /** Why a pasted signing secret cannot be this provider's, or null when it can. */
  secretProblem(secret: string): string | null;
  /** Verifies the delivery against every active signing secret, in constant time per comparison. */
  verify(rawBody: Buffer, headers: Headers, secrets: string[], now: number): SignatureCheck;
  /** Maps a verified, parsed payload. Throws HttpError(400) when it is not this provider's event. */
  parse(payload: unknown): ProviderEvent;
}

export type SignatureCheck = { ok: true } | { ok: false; reason: "signature" | "timestamp" };

/** Where a payment's attribution can come from, and which provider objects it belongs to. */
export type PaymentContext = {
  /** Candidate attribution tokens the provider carried back (reference id, metadata). */
  tokens: string[];
  /** Provider objects the payment belongs to (`subscription:sub_…`, `payment_intent:pi_…`): attribution is remembered per reference. */
  refs: string[];
  /** When the provider says the checkout or invoice was created (UTC ms); tokens are judged against it. */
  startedAt: number;
};

export type NormalizedPayment = PaymentContext & {
  kind: PaymentKind;
  /** One identity per movement of money, shared by every event type that reports it. */
  key: string;
  /** Integer amount in the currency's smallest unit; negative for a refund. */
  amountMinor: number;
  /** ISO 4217, any case. */
  currency: string;
  /** When the provider reported it (UTC ms). The same for every redelivery. */
  occurredAt: number;
  /** Recorded only when this earlier payment key was: a failed refund reverses a counted refund. */
  requiresKey?: string;
  /** Ignored when this tombstone key is already recorded: e.g. a late refund.created after refund.failed. */
  blockedByKey?: string;
};

export type ProviderEvent = {
  /** The provider's event id: the idempotency key of a delivery. */
  id: string;
  /** False for the provider's test or sandbox mode. */
  livemode: boolean;
  /** Revenue to record, or null when the event is acknowledged without any. */
  payment: NormalizedPayment | null;
  /** Why no revenue is recorded. */
  ignored?: Extract<PaymentDeliveryOutcome, `ignored_${string}`>;
  /** Attribution worth remembering although nothing was paid yet (an unpaid or free checkout). */
  bind?: PaymentContext;
};
