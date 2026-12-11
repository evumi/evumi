import { createHash, createHmac } from "node:crypto";
import {
  allowsCollection, deletePaymentConnection, hasPaymentConnection, paymentAttributionFor, paymentConnection,
  paymentConnectionByPublicId, paymentEventSeen, paymentKeySeen, prunePayments, recentPaymentDeliveries,
  recordPaymentDelivery, recordPaymentEvent, rememberPaymentAttribution,
  savePaymentConnection, setPaymentTestEvents, sitePreferences, type ControlDatabase, type PaymentConnectionRow,
} from "@evumi/db";
import {
  HttpError, PAYMENT_ATTRIBUTION_TTL_MS, PAYMENT_PROVIDERS, UNATTRIBUTED_PAYMENT_SOURCE, isIsoCurrency, isPaymentProvider,
  minorUnitsToDecimal, normalizeDomain, object, paymentEventName,
  type PaymentConnectionStatus, type PaymentDeliveryOutcome, type PaymentProvider, type PaymentSettings, type Receipt,
} from "@evumi/shared";
import { parseGeoHeaderSources } from "../geoip";
import { identityScope, peerAddress, resolveClient, visitorId } from "../identity";
import { seal, unseal } from "../sealed-credentials";
import { trustedProxiesFromEnv } from "../trusted-proxies";
import { attributionKey, issueAttributionToken, readAttributionToken } from "./attribution-token";
import type { NormalizedPayment, PaymentContext, PaymentProviderAdapter } from "./provider";
import { stripeAdapter } from "./stripe";

export const paymentAdapters: Record<PaymentProvider, PaymentProviderAdapter> = { stripe: stripeAdapter };

/** A rotated-out signing secret keeps verifying this long, for deliveries signed before the change. */
export const PAYMENT_SECRET_GRACE_MS = 24 * 60 * 60 * 1000;
export const PAYMENT_KEY_MISSING = "Configure TOKEN_ENCRYPTION_KEY on the server before connecting a payment provider.";
const ATTRIBUTION_BODY_BYTES = 4096;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type Secrets = { current: string; previous?: string };
type Attribution = { visitorIds: string[]; at: number; via: "token" | "stored" };
export type PaymentDependencies = {
  db: ControlDatabase;
  config: { appUrl: string; authSecret: string; trustProxy: boolean };
  queue: { enqueue(events: Receipt[]): Promise<unknown> };
  getPeer: (request: Request) => string | undefined;
  /** TOKEN_ENCRYPTION_KEY (32 bytes). Defaults to the environment, as other sealed credentials do. */
  key?: Buffer;
  now?: () => number;
  limits?: { webhookPerMinute?: number; unknownPerMinute?: number; attributionPerMinute?: number };
};

/** Requests per key in a fixed window, held in this process. Bounded: an idle key is forgotten. */
export class WindowLimit {
  private buckets = new Map<string, { count: number; resetAt: number }>();
  constructor(private max: number, private windowMs = 60_000, private maxKeys = 20_000) {}
  /** Seconds to wait when the key is over its limit, otherwise 0 (and the request is counted). */
  take(key: string, now: number): number {
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      if (this.buckets.size >= this.maxKeys) {
        for (const [name, entry] of this.buckets) if (entry.resetAt <= now) this.buckets.delete(name);
        if (this.buckets.size >= this.maxKeys) this.buckets.delete(this.buckets.keys().next().value!);
      }
      bucket = { count: 0, resetAt: now + this.windowMs };
      this.buckets.set(key, bucket);
    }
    if (bucket.count >= this.max) return Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    bucket.count++;
    return 0;
  }
}

/** Reads a request body once, as bytes, and stops at the limit. Nothing parses it before the caller does. */
export async function readRawBody(request: Request, maxBytes: number): Promise<Buffer> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new HttpError(413, "Request body too large");
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, "Missing request body");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new HttpError(413, "Request body too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

const noStore = { "cache-control": "no-store" };
const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { ...noStore, ...headers } });
const correlation = (value: string | null) => (value && /^[A-Za-z0-9-]{1,64}$/.test(value) ? value : undefined);
const hint = (secret: string) => `…${secret.slice(-4)}`;

/**
 * Payment-provider revenue: per-site connections, the webhook that turns a provider's signed
 * events into revenue events, and the attribution tokens that tie a payment to the visit that
 * started checkout. See docs-site/guides/payments.mdx for the model and its limits.
 */
export class PaymentService {
  private key: Buffer;
  private tokenKey: Buffer;
  private now: () => number;
  private webhookLimit: WindowLimit;
  private unknownLimit: WindowLimit;
  private attributionLimit: WindowLimit;
  private receiving = 0;
  private issuing = 0;
  private prunedAt = 0;
  /** Serializes concurrent webhook deliveries that refer to the same site+provider+payment key. */
  private inflight = new Map<string, Promise<unknown>>();
  constructor(private deps: PaymentDependencies) {
    this.key = deps.key ?? Buffer.from(process.env.TOKEN_ENCRYPTION_KEY || "", "base64");
    this.tokenKey = attributionKey(deps.config.authSecret);
    this.now = deps.now ?? Date.now;
    this.webhookLimit = new WindowLimit(deps.limits?.webhookPerMinute ?? 600);
    this.unknownLimit = new WindowLimit(deps.limits?.unknownPerMinute ?? 30);
    this.attributionLimit = new WindowLimit(deps.limits?.attributionPerMinute ?? 60);
  }

  /** Serializes async work per key so concurrent deliveries for one payment never race each other. */
  private async serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.inflight.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    const tracked = next.then(() => {}, () => {});
    this.inflight.set(key, tracked);
    try {
      return await next;
    } finally {
      if (this.inflight.get(key) === tracked) this.inflight.delete(key);
    }
  }
  private get canSave() {
    return this.key.length === 32;
  }
  private aad(siteId: string, provider: PaymentProvider) {
    return `payment:${provider}:${siteId}`;
  }
  private webhookUrl(connection: PaymentConnectionRow) {
    return new URL(`/api/payments/webhook/${connection.provider}/${connection.publicId}`, this.deps.config.appUrl).href;
  }
  /** Signing secrets that verify right now: the current one and, within its grace period, the previous. */
  private secrets(connection: PaymentConnectionRow, now: number): string[] {
    // A reserved URL has no secret yet: nothing can verify.
    if (!connection.secrets) return [];
    const stored = unseal<Secrets>(connection.secrets, this.key, this.aad(connection.siteId, connection.provider));
    return [stored.current, ...(stored.previous && connection.previousUntil && connection.previousUntil > now ? [stored.previous] : [])];
  }
  /** A stable, non-reversible name for an address in rate-limit maps; the address itself is not kept. */
  private bucket(address: string) {
    return createHmac("sha256", this.deps.config.authSecret).update(`payments-rl\0${address}`).digest("base64url");
  }
  /** The peer as security decisions see it (TRUST_PROXY / TRUSTED_PROXIES), for limiting guesses at endpoint ids. */
  private client(request: Request) {
    return this.bucket(peerAddress(request, this.deps.getPeer(request), this.deps.config.trustProxy, trustedProxiesFromEnv()));
  }
  /** The visitor address exactly as collection resolves it; the token's identity is built from it. */
  private visitorAddress(request: Request) {
    return resolveClient(request, this.deps.getPeer(request), parseGeoHeaderSources(process.env.GEO_HEADERS).includes("berth"), trustedProxiesFromEnv()).address;
  }

  private status(connection: PaymentConnectionRow | null, provider: PaymentProvider, canManage: boolean, now: number): PaymentConnectionStatus {
    if (!connection)
      return { provider, connected: false, webhookUrl: null, secretHint: null, previousSecretUntil: null, acceptTestEvents: false,
        connectedAt: null, rotatedAt: null, lastReceivedAt: null, lastOutcome: null, recent: [] };
    return {
      // Connected once a signing secret is stored; before that the URL is only reserved.
      provider, connected: !!connection.secrets,
      // The URL carries the unguessable id: only the people who manage the connection see it.
      webhookUrl: canManage ? this.webhookUrl(connection) : null,
      secretHint: canManage && connection.secrets ? connection.secretHint : null,
      previousSecretUntil: connection.previousUntil && connection.previousUntil > now ? connection.previousUntil : null,
      acceptTestEvents: connection.acceptTest, connectedAt: connection.secrets ? connection.createdAt : null, rotatedAt: connection.rotatedAt,
      lastReceivedAt: connection.lastReceivedAt, lastOutcome: connection.lastOutcome,
      recent: recentPaymentDeliveries(this.deps.db, connection.siteId, provider, now),
    };
  }

  /** Anyone who can open the site's settings sees whether a provider is connected; only team owners and admins see the URL. */
  settings(userId: string, siteId: string): PaymentSettings {
    const { db } = this.deps, site = db.site(userId, siteId), now = this.now();
    const canManage = ["owner", "admin"].includes(db.teamRole(userId, site.teamId));
    const preferences = sitePreferences(db, site.id);
    return {
      canSave: this.canSave, canManage, visitorIdentity: preferences.visitorIdentity, clientRevenue: preferences.clientRevenue,
      connections: PAYMENT_PROVIDERS.map((provider) => this.status(paymentConnection(db, site.id, provider), provider, canManage, now)),
    };
  }

  /**
   * Reserves a provider's webhook URL, stores or rotates its signing secret (the old one keeps
   * verifying for a day) or changes whether test-mode events are recorded. Team owners and admins only.
   */
  save(userId: string, siteId: string, providerId: string, input: unknown): PaymentSettings {
    const { db } = this.deps, site = db.site(userId, siteId);
    db.requireTeamAdmin(userId, site.teamId);
    if (!isPaymentProvider(providerId)) throw new HttpError(404, "Unknown payment provider");
    const data = object(input);
    if (Object.keys(data).some((key) => !["secret", "acceptTestEvents"].includes(key))) throw new HttpError(400, "Unknown payment connection field");
    if (data.acceptTestEvents !== undefined && typeof data.acceptTestEvents !== "boolean") throw new HttpError(400, "Invalid acceptTestEvents");
    const adapter = paymentAdapters[providerId], now = this.now();
    db.sqlite.transaction(() => {
      const existing = paymentConnection(db, site.id, providerId);
      const acceptTest = (data.acceptTestEvents as boolean | undefined) ?? existing?.acceptTest ?? false;
      if (!existing && !this.canSave) throw new HttpError(503, PAYMENT_KEY_MISSING);
      if (data.secret === undefined) {
        // Without a secret: reserve the webhook URL (the provider needs it before it issues a secret), or change the test-mode choice.
        if (existing) setPaymentTestEvents(db, site.id, providerId, acceptTest);
        else savePaymentConnection(db, { siteId: site.id, provider: providerId, secrets: "", secretHint: "", previousUntil: null, acceptTest, userId, rotated: false, now });
        return;
      }
      if (!this.canSave) throw new HttpError(503, PAYMENT_KEY_MISSING);
      if (typeof data.secret !== "string") throw new HttpError(400, "Invalid signing secret");
      const secret = data.secret.trim(), problem = adapter.secretProblem(secret);
      if (problem) throw new HttpError(400, problem);
      let secrets: Secrets = { current: secret }, previousUntil: number | null = null;
      if (existing?.secrets) {
        let previous: string | undefined;
        try { previous = unseal<Secrets>(existing.secrets, this.key, this.aad(site.id, providerId)).current; } catch { /* Sealed under another key: nothing to carry over. */ }
        if (previous && previous !== secret) {
          secrets = { current: secret, previous };
          previousUntil = now + PAYMENT_SECRET_GRACE_MS;
        }
      }
      savePaymentConnection(db, {
        siteId: site.id, provider: providerId, secrets: seal(secrets, this.key, this.aad(site.id, providerId)), secretHint: hint(secret),
        previousUntil, acceptTest, userId, rotated: !!existing?.secrets, now,
      });
    })();
    return this.settings(userId, siteId);
  }

  /** Stops accepting the provider's webhooks at once: the URL stops resolving and the secrets are deleted. */
  disconnect(userId: string, siteId: string, providerId: string): PaymentSettings {
    const { db } = this.deps, site = db.site(userId, siteId);
    db.requireTeamAdmin(userId, site.teamId);
    if (!isPaymentProvider(providerId)) throw new HttpError(404, "Unknown payment provider");
    deletePaymentConnection(db, site.id, providerId);
    return this.settings(userId, siteId);
  }

  /**
   * Issues an attribution token for whoever sent the request: the visitor hashes collection would
   * compute for it (same site, hostname, address and User-Agent, or the site's browser ID), sealed
   * for this site. Public like /api/event; only sites with a connected provider get one.
   */
  async attribution(request: Request): Promise<{ status: number; body: unknown; retryAfter?: number }> {
    const now = this.now(), address = this.visitorAddress(request);
    // Limited per visitor as collection sees them, so visitors behind one reverse proxy do not share a budget.
    // The work is a few hashes, and the concurrency cap below bounds whatever forged addresses add.
    const wait = this.attributionLimit.take(this.bucket(address), now);
    if (wait) return { status: 429, body: { error: "Too many requests" }, retryAfter: wait };
    if (this.issuing >= 64) return { status: 503, body: { error: "Busy; retry later" }, retryAfter: 1 };
    this.issuing++;
    try {
      let input: Record<string, unknown>;
      try { input = object(JSON.parse((await readRawBody(request, ATTRIBUTION_BODY_BYTES)).toString("utf8"))); }
      catch (error) { return error instanceof HttpError && error.status === 413 ? { status: 413, body: { error: error.message } } : { status: 400, body: { error: "Invalid request" } }; }
      const { db, config } = this.deps;
      const rawDomain = input.d ?? input.domain;
      const domain = typeof rawDomain === "string" ? normalizeDomain(rawDomain) : "";
      const browserId = input.evumi_id;
      if (!domain || domain.length > 253 || (browserId !== undefined && (typeof browserId !== "string" || !UUID.test(browserId))))
        return { status: 400, body: { error: "Invalid request" } };
      let hostname = domain;
      const rawUrl = input.u ?? input.url;
      if (rawUrl !== undefined) {
        try {
          if (typeof rawUrl !== "string" || rawUrl.length > 2000) throw new Error("url");
          hostname = normalizeDomain(new URL(rawUrl).hostname || domain);
        } catch { return { status: 400, body: { error: "Invalid request" } }; }
      }
      const site = db.resolveDomain(domain);
      // The same answer for an unknown site and one without a provider: nothing to learn by probing.
      if (!site || !hasPaymentConnection(db, site.id)) return { status: 404, body: { error: "Payments are not connected for this site" } };
      const preferences = sitePreferences(db, site.id);
      if (!allowsCollection(preferences, hostname, request.headers.get("origin"))) return { status: 403, body: { error: "This host is not allowed for the site" } };
      const { identityDomain, stableId } = identityScope(site, preferences, hostname, typeof browserId === "string" ? browserId.toLowerCase() : undefined, config.authSecret);
      let visitorIds: string[];
      if (stableId) visitorIds = [stableId];
      else {
        // Exactly what collection does: its client address rules, today's and yesterday's salt.
        const agent = request.headers.get("user-agent") || "", salts = db.salts(now);
        visitorIds = [visitorId(salts[0], identityDomain, address, agent), visitorId(salts[1], identityDomain, address, agent)];
      }
      return { status: 200, body: { token: issueAttributionToken(this.tokenKey, site.id, visitorIds, now), expiresAt: now + PAYMENT_ATTRIBUTION_TTL_MS } };
    } finally {
      this.issuing--;
    }
  }

  /** The visit a payment belongs to: a fresh token the provider carried back, else what an earlier payment of the same subscription or charge stored. */
  private attribute(connection: PaymentConnectionRow, context: PaymentContext): Attribution | null {
    for (const token of context.tokens) {
      const read = readAttributionToken(this.tokenKey, connection.siteId, token, context.startedAt);
      if (read.ok) return { visitorIds: read.claim.visitorIds, at: read.claim.issuedAt, via: "token" };
    }
    const stored = paymentAttributionFor(this.deps.db, connection.siteId, connection.provider, context.refs.map((ref) => this.ref(connection, ref)));
    return stored && { ...stored, via: "stored" };
  }
  /** Provider object ids are kept only as a hash scoped to the site. */
  private ref(connection: PaymentConnectionRow, ref: string) {
    return createHash("sha256").update(JSON.stringify(["evumi.payment.ref.v1", connection.siteId, connection.provider, ref])).digest("hex");
  }

  /** The revenue event for a payment. The id depends only on the payment, so a replay rebuilds the same receipt. */
  private receipt(connection: PaymentConnectionRow, payment: NormalizedPayment, attribution: Attribution | null, livemode: boolean, now: number): Receipt | null {
    const currency = payment.currency.toUpperCase(), amount = minorUnitsToDecimal(payment.amountMinor, currency);
    if (!amount || !isIsoCurrency(currency)) return null;
    const identity = JSON.stringify([connection.siteId, connection.provider, payment.key]);
    // No visit to join: the payment is its own anonymous visitor, derived from nothing but the payment.
    const anonymous = createHash("sha256").update(`evumi.payment.anonymous.v1\0${identity}`).digest("hex").slice(0, 32);
    const ids = attribution?.visitorIds.length ? attribution.visitorIds : [anonymous];
    return {
      id: createHash("sha256").update(`evumi.payment.v1\0${identity}`).digest("hex"),
      sequence: this.deps.db.nextSequence(),
      receivedAt: Math.min(payment.occurredAt, now),
      siteId: connection.siteId, teamId: connection.teamId,
      name: paymentEventName(payment.kind), hostname: connection.domain, pathname: "", referrer: "",
      props: { provider: connection.provider, payment_kind: payment.kind, ...(livemode ? {} : { payment_mode: "test" }) },
      interactive: false, scrollDepth: null, engagementTime: 0, trackerVersion: 0,
      utmSource: "", utmMedium: "", utmCampaign: "", utmContent: "", utmTerm: "",
      revenue: { amount, currency },
      visitorId: ids[0]!, previousVisitorId: ids[1] ?? ids[0]!,
      browser: "", os: "", device: "", country: "",
      // Replaced by the acquisition of the visit that started checkout when analytics finds it.
      source: UNATTRIBUTED_PAYMENT_SOURCE,
      paymentWebhook: true,
      ...(attribution ? { origin: { at: attribution.at, visitorIds: attribution.visitorIds } } : {}),
    };
  }

  /**
   * A provider's webhook delivery. The body is read once as bytes and verified before anything
   * parses it; a delivery is acknowledged only after its revenue event is in the ingest queue;
   * a provider event id, and each payment behind it, is recorded once.
   */
  async webhook(providerId: string, publicId: string, request: Request): Promise<Response> {
    const started = performance.now(), now = this.now(), { db } = this.deps;
    const log = (status: number, outcome: string) => {
      if (process.env.INTAKE_DIAGNOSTICS === "false") return;
      // Never the payload, a customer, an amount or an address.
      console.log(JSON.stringify({ event: "payment_webhook", provider: isPaymentProvider(providerId) ? providerId : undefined,
        requestId: correlation(request.headers.get("x-request-id")), status, outcome, ms: Math.round(performance.now() - started) }));
    };
    const client = this.client(request);
    const connection = isPaymentProvider(providerId) && /^[A-Za-z0-9_-]{20,64}$/.test(publicId) ? paymentConnectionByPublicId(db, providerId, publicId) : null;
    if (!connection) {
      // Guessing ids is rate limited per client and learns nothing: unknown and malformed look alike.
      const wait = this.unknownLimit.take(client, now);
      log(wait ? 429 : 404, "unknown_endpoint");
      return wait ? reply(429, { error: "Too many requests" }, { "retry-after": String(wait) }) : reply(404, { error: "Not found" });
    }
    const adapter = paymentAdapters[connection.provider];
    const finish = (status: number, outcome: PaymentDeliveryOutcome, body: unknown = { received: true }, headers: Record<string, string> = {}) => {
      // A counter that cannot be written must not change what the provider is told.
      try { recordPaymentDelivery(db, connection.siteId, connection.provider, outcome, now); } catch { /* Shown as missing, never as a failed delivery. */ }
      log(status, outcome);
      return reply(status, body, headers);
    };
    const wait = this.webhookLimit.take(connection.publicId, now);
    if (wait) { log(429, "rate_limited"); return reply(429, { error: "Too many requests" }, { "retry-after": String(wait) }); }
    if (this.receiving >= 64) { log(503, "busy"); return reply(503, { error: "Busy; retry later" }, { "retry-after": "1" }); }
    this.receiving++;
    try {
      let raw: Buffer;
      try { raw = await readRawBody(request, adapter.maxBodyBytes); }
      catch (error) {
        const status = error instanceof HttpError ? error.status : 400;
        return finish(status, "rejected_payload", { error: status === 413 ? "Request body too large" : "Invalid request" });
      }
      let secrets: string[];
      try { secrets = this.secrets(connection, now); }
      catch {
        // The sealing key changed or is missing. The provider retries; nothing is recorded as received.
        log(503, "secret_unavailable");
        return reply(503, { error: "Signing secret unavailable" }, { "retry-after": "60" });
      }
      const check = adapter.verify(raw, request.headers, secrets, now);
      if (!check.ok) return finish(400, check.reason === "timestamp" ? "rejected_timestamp" : "rejected_signature", { error: "Signature verification failed" });
      let event: ReturnType<PaymentProviderAdapter["parse"]>;
      try { event = adapter.parse(JSON.parse(raw.toString("utf8"))); }
      catch { return finish(400, "rejected_payload", { error: "Unsupported webhook payload" }); }
      if (!event.livemode && !connection.acceptTest) return finish(200, "ignored_test_mode");
      // A paused site collects nothing, from the provider either.
      if (!sitePreferences(db, connection.siteId).collectionEnabled) return finish(200, "ignored_paused");
      const context = event.payment ?? event.bind;
      if (!context) return finish(200, event.ignored ?? "ignored_event_type");
      // The ledger keeps hashes: neither the provider's event id nor its object ids are stored.
      const eventId = this.ref(connection, `event:${event.id}`);
      const keyOf = (key: string) => this.ref(connection, `payment:${key}`);
      if (paymentEventSeen(db, connection.siteId, connection.provider, eventId)) return finish(200, "duplicate");

      const payment = event.payment;
      if (!payment) {
        const attribution = this.attribute(connection, context);
        if (attribution && context.refs.length)
          rememberPaymentAttribution(db, connection.siteId, connection.provider, context.refs.map((ref) => this.ref(connection, ref)),
            { visitorIds: attribution.visitorIds, at: attribution.at }, now);
        return finish(200, event.ignored ?? "ignored_not_paid");
      }
      const lockKey = `${connection.siteId}:${connection.provider}:${keyOf(payment.requiresKey ?? payment.key)}`;
      return await this.serialized(lockKey, async () => {
        if (paymentEventSeen(db, connection.siteId, connection.provider, eventId)) return finish(200, "duplicate");
        const attribution = this.attribute(connection, context);
        // Remember who started this subscription or payment, so its renewals and refunds can inherit it.
        if (attribution && context.refs.length)
          rememberPaymentAttribution(db, connection.siteId, connection.provider, context.refs.map((ref) => this.ref(connection, ref)),
            { visitorIds: attribution.visitorIds, at: attribution.at }, now);
        const paymentKey = keyOf(payment.key);
        if (paymentKeySeen(db, connection.siteId, connection.provider, paymentKey)) {
          recordPaymentEvent(db, connection.siteId, connection.provider, eventId, null, now);
          return finish(200, "duplicate");
        }
        if (payment.requiresKey && !paymentKeySeen(db, connection.siteId, connection.provider, keyOf(payment.requiresKey))) {
          // Record a tombstone for an out-of-order failed/canceled refund so a late refund.created is ignored.
          recordPaymentEvent(db, connection.siteId, connection.provider, eventId, paymentKey, now);
          return finish(200, "ignored_not_paid");
        }
        if (payment.blockedByKey && paymentKeySeen(db, connection.siteId, connection.provider, keyOf(payment.blockedByKey))) {
          recordPaymentEvent(db, connection.siteId, connection.provider, eventId, null, now);
          return finish(200, "ignored_not_paid");
        }
        const receipt = this.receipt(connection, payment, attribution, event.livemode, now);
        if (!receipt) return finish(400, "rejected_payload", { error: "Unsupported amount or currency" });
        try { await this.deps.queue.enqueue([receipt]); }
        catch {
          return finish(503, "failed_queue", { error: "Event queue unavailable; retry later" }, { "retry-after": "5" });
        }
        // Record only after durable enqueue succeeds: a crash or queue outage never permanently locks
        // out retries, and DuckDB deduplicates the deterministic receipt.id if recording fails.
        try { recordPaymentEvent(db, connection.siteId, connection.provider, eventId, paymentKey, now); }
        catch { /* Enqueue succeeded; deterministic receipt.id protects against duplicate counting. */ }
        if (now - this.prunedAt > 3_600_000) { this.prunedAt = now; try { prunePayments(db, now); } catch { /* Retention is best effort. */ } }
        return finish(200, attribution?.via === "token" ? "accepted_attributed" : attribution ? "accepted_inherited" : "accepted_unattributed");
      });
    } finally {
      this.receiving--;
    }
  }
}
