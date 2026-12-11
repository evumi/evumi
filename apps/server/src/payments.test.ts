import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ControlDatabase, paymentConnection, savePreferences, saveSiteMember } from "@evumi/db";
import type { IngestQueue, ImportQueue } from "@evumi/queue";
import {
  PAYMENT_ATTRIBUTION_TTL_MS, STRIPE_WEBHOOK_EVENT_TYPES, UNATTRIBUTED_PAYMENT_SOURCE, minorUnitsToDecimal,
  type PaymentSettings, type Receipt,
} from "@evumi/shared";
import { createApp } from "./server";
import { ImportService } from "./services/imports";
import { PaymentService, PAYMENT_KEY_MISSING, PAYMENT_SECRET_GRACE_MS, WindowLimit } from "./services/payments";
import { attributionKey, issueAttributionToken, readAttributionToken } from "./services/payments/attribution-token";
import { stripeAdapter, verifyStripeSignature } from "./services/payments/stripe";
import type { AgentClassifier } from "./services/ua-classifier";
import type { ServerConfig } from "./types";

const SECRET = "whsec_" + "a".repeat(32);
const OTHER_SECRET = "whsec_" + "b".repeat(32);
const sealingKey = Buffer.alloc(32, 7).toString("base64");

/** A `Stripe-Signature` header as Stripe builds it: HMAC-SHA256 of `<t>.<body>` under each active secret. */
function signature(body: string | Buffer, secrets: string | string[] = SECRET, at = Date.now()) {
  const t = Math.floor(at / 1000);
  const v1 = [secrets].flat().map((secret) => "v1=" + createHmac("sha256", secret).update(`${t}.`).update(body).digest("hex"));
  return [`t=${t}`, ...v1, "v0=" + "0".repeat(64)].join(",");
}
const seconds = (at: number) => Math.floor(at / 1000);
let serial = 0;
const stripeEvent = (type: string, object: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  id: `evt_${++serial}`, object: "event", api_version: "2026-11-18.endive", created: seconds(Date.now()), livemode: true, type, data: { object }, ...extra,
});
const session = (fields: Record<string, unknown> = {}) => ({
  id: `cs_${++serial}`, object: "checkout.session", mode: "payment", payment_status: "paid", status: "complete", amount_total: 4900, currency: "usd",
  created: seconds(Date.now()), client_reference_id: null, metadata: {}, invoice: null, subscription: null, payment_intent: `pi_${serial}`,
  customer: "cus_SECRET", customer_details: { email: "buyer@example.test" }, ...fields,
});
const invoice = (fields: Record<string, unknown> = {}) => ({
  id: `in_${++serial}`, object: "invoice", status: "paid", amount_paid: 1900, currency: "usd", billing_reason: "subscription_cycle",
  created: seconds(Date.now()), metadata: {}, customer_email: "buyer@example.test",
  parent: { type: "subscription_details", subscription_details: { subscription: "sub_1", metadata: {} } }, ...fields,
});

// ── Signature verification ──────────────────────────────────────────────────────────────────────

test("Stripe signatures: valid, tampered, stale, wrong secret, rolled secrets", () => {
  const now = Date.UTC(2026, 11, 1, 12, 0, 0), body = Buffer.from('{"id":"evt_1","object":"event"}');
  const verify = (header: string | null, secrets = [SECRET], payload = body, at = now) => verifyStripeSignature(payload, header, secrets, at);
  expect(verify(signature(body, SECRET, now))).toEqual({ ok: true });
  // Unknown entries (debug metadata) and any entry order are accepted; v0 never verifies.
  const t = seconds(now), v1 = createHmac("sha256", SECRET).update(`${t}.`).update(body).digest("hex");
  expect(verify(`secret=whsec_****,v1=${v1},destination=we_1,t=${t},payload=a25aefc6`)).toEqual({ ok: true });
  expect(verify(`t=${t},v0=${v1}`)).toEqual({ ok: false, reason: "signature" });
  // One altered byte of the body, or of the signature.
  expect(verify(signature(body, SECRET, now), [SECRET], Buffer.from('{"id":"evt_2","object":"event"}'))).toEqual({ ok: false, reason: "signature" });
  expect(verify(`t=${t},v1=${v1.slice(0, -1)}${v1.endsWith("0") ? "1" : "0"}`)).toEqual({ ok: false, reason: "signature" });
  // The timestamp is signed: changing it breaks the signature, and an old delivery is refused as stale.
  expect(verify(`t=${t + 1},v1=${v1}`)).toEqual({ ok: false, reason: "signature" });
  expect(verify(signature(body, SECRET, now - 6 * 60_000))).toEqual({ ok: false, reason: "timestamp" });
  expect(verify(signature(body, SECRET, now - 4 * 60_000))).toEqual({ ok: true });
  expect(verify(signature(body, SECRET, now + 6 * 60_000))).toEqual({ ok: false, reason: "timestamp" });
  // Wrong secret, no secret, no header, malformed header.
  expect(verify(signature(body, OTHER_SECRET, now))).toEqual({ ok: false, reason: "signature" });
  expect(verify(signature(body, SECRET, now), [])).toEqual({ ok: false, reason: "signature" });
  for (const header of [null, "", "t=abc,v1=zz", `v1=${v1}`, `t=${t}`, "garbage"]) expect(verify(header)).toEqual({ ok: false, reason: "signature" });
  // While a secret is rolled Stripe sends one v1 per active secret; either stored secret verifies.
  const rolled = signature(body, [SECRET, OTHER_SECRET], now);
  expect(verify(rolled, [OTHER_SECRET])).toEqual({ ok: true });
  expect(verify(rolled, [SECRET])).toEqual({ ok: true });
  expect(verify(signature(body, SECRET, now), [OTHER_SECRET, SECRET])).toEqual({ ok: true });
  expect(verify(rolled, ["whsec_" + "c".repeat(32)])).toEqual({ ok: false, reason: "signature" });
});

test("only a webhook signing secret is accepted, never an API key", () => {
  expect(stripeAdapter.secretProblem(SECRET)).toBeNull();
  for (const key of ["sk_live_" + "x".repeat(24), "rk_live_" + "x".repeat(24), "pk_test_" + "x".repeat(24)]) expect(stripeAdapter.secretProblem(key)).toContain("API key");
  for (const bad of ["", "secret", "whsec_short", "whsec_" + "a".repeat(20) + " x"]) expect(stripeAdapter.secretProblem(bad)).toBeTruthy();
});

// ── Attribution tokens ──────────────────────────────────────────────────────────────────────────

test("attribution tokens: issue, read, forgery, expiry, other site", () => {
  const key = attributionKey("server-secret-of-at-least-32-characters"), now = Date.UTC(2026, 11, 1, 12, 0, 0);
  const ids = ["a".repeat(32), "b".repeat(32)];
  const token = issueAttributionToken(key, "site-1", ids, now);
  // Fits Stripe's client_reference_id: alphanumerics, dashes and underscores, at most 200 characters.
  expect(token).toMatch(/^ev1_[A-Za-z0-9_-]{60,196}$/);
  expect(readAttributionToken(key, "site-1", token, now + 60_000)).toEqual({ ok: true, claim: { visitorIds: ids, issuedAt: now } });
  // Nothing readable inside: no visitor hash, and two tokens for the same visitor differ.
  expect(Buffer.from(token.slice(4), "base64url").toString("hex")).not.toContain("a".repeat(32));
  expect(issueAttributionToken(key, "site-1", ids, now)).not.toBe(token);
  // Another site's token, another server's key, an altered token, a made-up one.
  expect(readAttributionToken(key, "site-2", token, now)).toEqual({ ok: false, reason: "invalid" });
  expect(readAttributionToken(attributionKey("another-server-secret-32-characters!!"), "site-1", token, now)).toEqual({ ok: false, reason: "invalid" });
  for (let index = 4; index < token.length; index += 7) {
    const altered = token.slice(0, index) + (token[index] === "A" ? "B" : "A") + token.slice(index + 1);
    expect(readAttributionToken(key, "site-1", altered, now).ok).toBe(false);
  }
  for (const forged of ["ev1_" + Buffer.alloc(66, 1).toString("base64url"), "ev1_", "cart_1234", "ev1_!!!", "x".repeat(300)])
    expect(readAttributionToken(key, "site-1", forged, now)).toEqual({ ok: false, reason: "invalid" });
  // Valid for 24 hours, judged against when the provider says the checkout was created.
  expect(readAttributionToken(key, "site-1", token, now + PAYMENT_ATTRIBUTION_TTL_MS).ok).toBe(true);
  expect(readAttributionToken(key, "site-1", token, now + PAYMENT_ATTRIBUTION_TTL_MS + 1000)).toEqual({ ok: false, reason: "expired" });
  // A token issued long after the checkout it arrived with is not that checkout's token.
  expect(readAttributionToken(key, "site-1", token, now - 3_600_000)).toEqual({ ok: false, reason: "invalid" });
  expect(() => issueAttributionToken(key, "site-1", ["203.0.113.9"], now)).toThrow();
  expect(() => issueAttributionToken(key, "site-1", [], now)).toThrow();
});

// ── Event mapping and currencies ────────────────────────────────────────────────────────────────

test("Stripe events map to payments, renewals and refunds; everything else is ignored", () => {
  const parse = (type: string, object: Record<string, unknown>, extra = {}) => stripeAdapter.parse(stripeEvent(type, object, extra));
  const oneTime = parse("checkout.session.completed", session({ id: "cs_1", payment_intent: "pi_1", client_reference_id: "ev1_abc", metadata: { evumi_attribution: "ev1_def", other: "x" } }));
  expect(oneTime.payment).toMatchObject({ kind: "one_time", key: "checkout:cs_1", amountMinor: 4900, currency: "usd", tokens: ["ev1_abc", "ev1_def"], refs: ["payment_intent:pi_1"] });
  // A reference id that is not a token (a cart id) is left alone.
  expect(parse("checkout.session.completed", session({ client_reference_id: "cart_42" })).payment?.tokens).toEqual([]);
  // A subscription checkout and its first invoice are one payment.
  const subscribed = parse("checkout.session.completed", session({ mode: "subscription", invoice: "in_9", subscription: "sub_9", payment_intent: null }));
  expect(subscribed.payment).toMatchObject({ kind: "subscription", key: "invoice:in_9", refs: ["subscription:sub_9", "invoice:in_9"] });
  expect(parse("invoice.paid", invoice({ id: "in_9", billing_reason: "subscription_create", parent: { subscription_details: { subscription: "sub_9", metadata: { evumi_attribution: "ev1_meta" } } } })).payment)
    .toMatchObject({ kind: "subscription", key: "invoice:in_9", tokens: ["ev1_meta"], refs: ["subscription:sub_9", "invoice:in_9"] });
  // Renewals, on current and on earlier API versions.
  expect(parse("invoice.paid", invoice({ id: "in_10" })).payment).toMatchObject({ kind: "renewal", key: "invoice:in_10", amountMinor: 1900, refs: ["subscription:sub_1", "invoice:in_10"] });
  expect(parse("invoice.paid", invoice({ id: "in_11", parent: undefined, subscription: "sub_old", subscription_details: { metadata: { evumi_attribution: "ev1_old" } }, payment_intent: "pi_old", charge: "ch_old" })).payment)
    .toMatchObject({ kind: "renewal", tokens: ["ev1_old"], refs: ["subscription:sub_old", "invoice:in_11", "payment_intent:pi_old", "charge:ch_old"] });
  expect(parse("invoice.paid", invoice({ id: "in_12", billing_reason: "manual", parent: null })).payment).toMatchObject({ kind: "invoice", refs: ["invoice:in_12"] });
  // A delayed payment method: nothing is paid at completion, the later event carries the money.
  const pending = parse("checkout.session.completed", session({ id: "cs_2", payment_status: "unpaid", client_reference_id: "ev1_abc" }));
  expect(pending).toMatchObject({ payment: null, ignored: "ignored_not_paid", bind: { tokens: ["ev1_abc"] } });
  expect(parse("checkout.session.async_payment_succeeded", session({ id: "cs_2" })).payment).toMatchObject({ kind: "one_time", key: "checkout:cs_2" });
  // Free trials and setup sessions carry no revenue.
  expect(parse("checkout.session.completed", session({ mode: "subscription", amount_total: 0, subscription: "sub_t" }))).toMatchObject({ payment: null, ignored: "ignored_zero_amount", bind: { refs: expect.arrayContaining(["subscription:sub_t"]) } });
  expect(parse("checkout.session.completed", session({ mode: "setup" }))).toMatchObject({ payment: null, ignored: "ignored_event_type" });
  expect(parse("invoice.paid", invoice({ amount_paid: 0 }))).toMatchObject({ payment: null, ignored: "ignored_zero_amount" });
  // Refunds are negative; a failed refund undoes one that was counted.
  const refund = { id: "re_1", object: "refund", amount: 1500, currency: "usd", status: "succeeded", payment_intent: "pi_1", charge: "ch_1", created: 1 };
  expect(parse("refund.created", refund).payment).toMatchObject({ kind: "refund", key: "refund:re_1", amountMinor: -1500, refs: ["payment_intent:pi_1", "charge:ch_1"] });
  expect(parse("refund.updated", { ...refund, status: "pending" }).payment).toMatchObject({ kind: "refund", key: "refund:re_1" });
  expect(parse("refund.failed", { ...refund, status: "failed" }).payment).toMatchObject({ kind: "refund_reversal", key: "refund_reversal:re_1", requiresKey: "refund:re_1", amountMinor: 1500 });
  // Events that report the same money again, unrelated events and thin events are acknowledged and ignored.
  for (const [type, object] of [["payment_intent.succeeded", { id: "pi_1", object: "payment_intent", amount: 4900 }], ["charge.succeeded", { id: "ch_1", object: "charge" }],
    ["invoice.payment_succeeded", invoice()], ["customer.created", { id: "cus_1", object: "customer" }], ["checkout.session.expired", session()], ["charge.refunded", { id: "ch_1", object: "charge" }]] as const)
    expect(parse(type, object)).toMatchObject({ payment: null, ignored: "ignored_event_type" });
  expect(stripeAdapter.parse({ id: "evt_thin", object: "v2.core.event", type: "v1.billing.meter.no_meter_found", livemode: true })).toMatchObject({ id: "evt_thin", payment: null, ignored: "ignored_event_type" });
  expect(parse("checkout.session.completed", session(), { livemode: false }).livemode).toBe(false);
  // Every type the settings page tells people to select is one this adapter maps.
  const sample: Record<string, Record<string, unknown>> = { checkout: session(), invoice: invoice(), refund };
  for (const type of STRIPE_WEBHOOK_EVENT_TYPES) expect([type, parse(type, sample[type.split(".")[0]!]!).ignored]).toEqual([type, undefined]);
  // Not an event at all.
  for (const bad of [null, [], "x", {}, { object: "event" }, { id: "evt_1", object: "event", type: "invoice.paid", data: { object: invoice() } /* no created */ }])
    expect(() => stripeAdapter.parse(bad)).toThrow();
});

test("minor units become exact decimal amounts per currency", () => {
  expect(minorUnitsToDecimal(4900, "usd")).toBe("49.00");
  expect(minorUnitsToDecimal(5, "EUR")).toBe("0.05");
  expect(minorUnitsToDecimal(-1500, "usd")).toBe("-15.00");
  // Zero-decimal currencies are whole units; ISK and UGX keep Stripe's two-decimal representation.
  expect(minorUnitsToDecimal(500, "jpy")).toBe("500");
  expect(minorUnitsToDecimal(12000, "KRW")).toBe("12000");
  expect(minorUnitsToDecimal(500, "isk")).toBe("5.00");
  expect(minorUnitsToDecimal(500, "ugx")).toBe("5.00");
  // Three-decimal currencies.
  expect(minorUnitsToDecimal(1234, "kwd")).toBe("1.234");
  expect(minorUnitsToDecimal(5, "bhd")).toBe("0.005");
  for (const bad of [1.5, NaN, "100", null, 1e21]) expect(minorUnitsToDecimal(bad, "usd")).toBeNull();
  // Every result fits the revenue format events carry.
  for (const [amount, currency] of [[999_999_999_999, "usd"], [1, "jpy"], [-1, "kwd"]] as const)
    expect(minorUnitsToDecimal(amount, currency)).toMatch(/^-?\d{1,15}(\.\d{1,3})?$/);
});

test("rate limit windows count per key and forget idle keys", () => {
  const limit = new WindowLimit(2, 60_000, 3);
  expect([limit.take("a", 0), limit.take("a", 1), limit.take("a", 2)]).toEqual([0, 0, 60]);
  expect(limit.take("b", 2)).toBe(0);
  expect(limit.take("a", 60_001)).toBe(0);
  for (const key of ["c", "d", "e", "f"]) expect(limit.take(key, 60_002)).toBe(0);
});

// ── The application: settings, webhook, attribution endpoint ────────────────────────────────────

const classifier = { classify: async () => ({ bot: false }), stats: () => ({}), close() {} } as unknown as AgentClassifier;

/** The app with a signed-in owner and one site. `key: null` runs it without TOKEN_ENCRYPTION_KEY. */
async function fixture(options: { key?: string | null } = {}) {
  const db = new ControlDatabase(":memory:");
  const directory = mkdtempSync(join(tmpdir(), "evumi-payments-"));
  const config: ServerConfig = {
    appUrl: "http://localhost:8787", port: 8787, sqlitePath: ":memory:", redisUrl: "redis://localhost:6379",
    analyticsUrl: "http://127.0.0.1:9", analyticsPort: 9, dataDir: directory, importsDir: directory,
    authSecret: crypto.randomUUID() + crypto.randomUUID(), internalSecret: crypto.randomUUID(), trustProxy: false, allowSignup: true,
  };
  const receipts: Receipt[] = [];
  const state = { queueDown: false };
  const queue = { async health() {}, async enqueue(events: Receipt[]) { if (state.queueDown) throw new Error("Redis down"); receipts.push(...events); } } as unknown as IngestQueue;
  const imports = new ImportService(db, { async add() {}, async close() {} } as unknown as ImportQueue, directory);
  // Sign-up is rate limited per client address; every account signs up from its own.
  const randomPeer = () => `198.18.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}`;
  let peer = randomPeer();
  // The service reads the sealing key once, when the app is composed; the environment is restored at once.
  const previous = process.env.TOKEN_ENCRYPTION_KEY;
  if (options.key === null) delete process.env.TOKEN_ENCRYPTION_KEY; else process.env.TOKEN_ENCRYPTION_KEY = options.key ?? sealingKey;
  let app: { handle(request: Request): Promise<Response> };
  try { app = createApp({ config, db, queue, bots: { async enqueue() { return true; } }, imports, classifier, getPeer: () => peer }); }
  finally { if (previous === undefined) delete process.env.TOKEN_ENCRYPTION_KEY; else process.env.TOKEN_ENCRYPTION_KEY = previous; }
  const request = (path: string, init: RequestInit = {}) => app.handle(new Request(path.startsWith("http") ? path : config.appUrl + path, init));
  const json = (body: unknown, method = "POST"): RequestInit => ({ method, headers: { "content-type": "application/json", origin: config.appUrl }, body: JSON.stringify(body) });
  const account = async (name: string) => {
    peer = randomPeer();
    const signup = await request("/api/auth/sign-up/email", json({ name, email: `${name.toLowerCase()}@example.test`, password: crypto.randomUUID() }));
    expect(signup.status).toBe(200);
    const cookie = signup.headers.getSetCookie().map((value) => value.split(";")[0]).join("; "), id = (await signup.json()).user.id as string;
    return { id, call: (path: string, init: RequestInit = {}) => request(path, { ...init, headers: { cookie, ...init.headers } }) };
  };
  const owner = await account("Owner");
  const team = (await (await owner.call("/api/me")).json()).teams[0] as { id: string };
  const createSite = async (domain: string) => (await (await owner.call("/api/sites", json({ teamId: team.id, domain, timezone: "UTC" }))).json()) as { id: string };
  const site = await createSite("shop.test");
  const settings = async (siteId = site.id) => (await (await owner.call(`/api/sites/${siteId}/payments`)).json()) as PaymentSettings;
  /** Connects Stripe and returns the webhook path. */
  const connect = async (siteId = site.id, body: Record<string, unknown> = { secret: SECRET }) => {
    const response = await owner.call(`/api/sites/${siteId}/payments/stripe`, json(body, "PUT"));
    expect(response.status).toBe(200);
    return new URL(((await response.json()) as PaymentSettings).connections[0]!.webhookUrl!).pathname;
  };
  /** Delivers an event as Stripe would: the exact bytes that were signed, no cookies, no Origin. */
  const deliver = (path: string, event: unknown, init: { secret?: string | string[]; at?: number; body?: string; headers?: Record<string, string> } = {}) => {
    const body = init.body ?? JSON.stringify(event);
    return request(path, { method: "POST", body, headers: { "content-type": "application/json; charset=utf-8", "stripe-signature": signature(body, init.secret ?? SECRET, init.at), ...init.headers } });
  };
  const outcomes = async (siteId = site.id) => Object.fromEntries((await settings(siteId)).connections[0]!.recent.map((entry) => [entry.outcome, entry.count]));
  return {
    db, config, receipts, state, request, json, account, owner, team, site, createSite, settings, connect, deliver, outcomes,
    tokenKey: attributionKey(config.authSecret),
    async close() { await imports.dispatch(); await imports.close(); db.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

test("connecting is for team owners and admins, needs the sealing key, and never returns the secret", async () => {
  const f = await fixture();
  try {
    const base = `/api/sites/${f.site.id}/payments`;
    // No session: every management route refuses before doing anything.
    for (const init of [{}, f.json({ secret: SECRET }, "PUT"), { method: "DELETE", headers: { origin: f.config.appUrl } }] as RequestInit[])
      expect((await f.request(init.method === "PUT" || init.method === "DELETE" ? `${base}/stripe` : base, init)).status).toBe(401);
    expect(await f.settings()).toMatchObject({ canSave: true, canManage: true, visitorIdentity: "cookieless", connections: [{ provider: "stripe", connected: false, webhookUrl: null }] });

    const admin = await f.account("Admin"), editor = await f.account("Editor"), viewer = await f.account("Viewer"), outsider = await f.account("Outsider");
    for (const [member, role] of [[admin, "admin"], [editor, "editor"], [viewer, "viewer"]] as const)
      f.db.sqlite.query("INSERT INTO memberships(team_id,user_id,role,created_at) VALUES (?,?,?,0)").run(f.team.id, member.id, role);
    const guest = await f.account("Guest");
    saveSiteMember(f.db, f.owner.id, f.site.id, { email: "guest@example.test", role: "editor" });
    const put = (who: typeof admin, body: unknown = { secret: SECRET }) => who.call(`${base}/stripe`, f.json(body, "PUT"));
    for (const who of [editor, viewer, guest]) {
      expect((await put(who)).status).toBe(403);
      expect((await who.call(`${base}/stripe`, { method: "DELETE", headers: { origin: f.config.appUrl } })).status).toBe(403);
    }
    expect((await put(outsider)).status).toBe(404);
    expect((await outsider.call(base)).status).toBe(404);
    expect(paymentConnection(f.db, f.site.id, "stripe")).toBeNull();

    // The provider issues a signing secret only for a URL it knows, so the URL can be reserved first.
    // Until the secret is saved nothing verifies, and the site issues no tokens.
    const reserved = (await (await put(admin, {})).json()) as PaymentSettings;
    expect(reserved.connections[0]).toMatchObject({ connected: false, secretHint: null, rotatedAt: null });
    const reservedPath = new URL(reserved.connections[0]!.webhookUrl!).pathname;
    expect((await f.deliver(reservedPath, stripeEvent("checkout.session.completed", session()))).status).toBe(400);
    expect((await f.request("/api/payments/attribution", { method: "POST", body: JSON.stringify({ d: "shop.test" }) })).status).toBe(404);
    expect(f.receipts).toHaveLength(0);
    // Validation: it must be a signing secret, and unknown providers do not exist.
    expect((await put(admin, { secret: "sk_live_" + "x".repeat(24) })).status).toBe(400);
    expect((await put(admin, { secret: SECRET, extra: 1 })).status).toBe(400);
    expect((await admin.call(`${base}/paddle`, f.json({ secret: SECRET }, "PUT"))).status).toBe(404);

    const connected = await put(admin);
    expect(connected.status).toBe(200);
    const text = await connected.text(), body = JSON.parse(text) as PaymentSettings;
    expect(text).not.toContain(SECRET);
    expect(body.connections[0]).toMatchObject({ connected: true, secretHint: "…aaaa", acceptTestEvents: false, rotatedAt: null });
    expect(body.connections[0]!.webhookUrl).toMatch(/^http:\/\/localhost:8787\/api\/payments\/webhook\/stripe\/[A-Za-z0-9_-]{32}$/);
    // Saving the secret keeps the reserved URL.
    expect(new URL(body.connections[0]!.webhookUrl!).pathname).toBe(reservedPath);
    // Sealed at rest, and bound to this site.
    const row = paymentConnection(f.db, f.site.id, "stripe")!;
    expect(row.secrets).not.toContain("whsec_");
    expect(JSON.stringify(f.db.sqlite.query("SELECT * FROM payment_connections").all())).not.toContain(SECRET);
    // Members who cannot manage it learn that it is connected, not where the webhook lives.
    const seen = (await (await viewer.call(base)).json()) as PaymentSettings;
    expect(seen).toMatchObject({ canManage: false, connections: [{ connected: true, webhookUrl: null, secretHint: null }] });

    // A team that requires two-factor authentication refuses an admin who has not enabled it.
    f.db.sqlite.query("UPDATE user SET two_factor_enabled=1 WHERE id=?").run(f.owner.id);
    f.db.sqlite.query("UPDATE teams SET require_two_factor=1 WHERE id=?").run(f.team.id);
    for (const response of [await admin.call(base), await put(admin, { secret: OTHER_SECRET }), await admin.call(`${base}/stripe`, { method: "DELETE", headers: { origin: f.config.appUrl } })])
      expect([response.status, (await response.json()).code]).toEqual([403, "two_factor_required"]);
    expect(paymentConnection(f.db, f.site.id, "stripe")!.secretHint).toBe("…aaaa");
    // The webhook itself is a machine: the policy for people does not stop deliveries.
    const path = new URL(body.connections[0]!.webhookUrl!).pathname;
    expect((await f.deliver(path, stripeEvent("checkout.session.completed", session()))).status).toBe(200);
    expect(f.receipts).toHaveLength(1);
    f.db.sqlite.query("UPDATE teams SET require_two_factor=0 WHERE id=?").run(f.team.id);

    // Disconnecting removes the secrets and the URL stops resolving.
    expect((await admin.call(`${base}/stripe`, { method: "DELETE", headers: { origin: f.config.appUrl } })).status).toBe(200);
    expect(paymentConnection(f.db, f.site.id, "stripe")).toBeNull();
    expect((await f.deliver(path, stripeEvent("checkout.session.completed", session()))).status).toBe(404);
    expect(f.receipts).toHaveLength(1);
  } finally { await f.close(); }
});

test("without TOKEN_ENCRYPTION_KEY a signing secret is refused, not stored in the clear", async () => {
  const f = await fixture({ key: null });
  try {
    expect((await f.settings()).canSave).toBe(false);
    const response = await f.owner.call(`/api/sites/${f.site.id}/payments/stripe`, f.json({ secret: SECRET }, "PUT"));
    expect([response.status, (await response.json()).error]).toEqual([503, PAYMENT_KEY_MISSING]);
    expect(f.db.sqlite.query("SELECT count(*) n FROM payment_connections").get()).toEqual({ n: 0 });
  } finally { await f.close(); }
});

test("webhook: raw bytes are verified before parsing, without a session, and only signed deliveries count", async () => {
  const f = await fixture();
  try {
    const path = await f.connect();
    // Bytes a JSON parser would not reproduce: odd spacing, escapes, key order, a trailing newline.
    const event = stripeEvent("checkout.session.completed", session({ id: "cs_raw" }));
    const body = JSON.stringify(event, null, 3).replace('"cs_raw"', '"cs_\\u0072aw"') + "\n";
    const accepted = await f.deliver(path, null, { body });
    expect([accepted.status, await accepted.json()]).toEqual([200, { received: true }]);
    // No session, no CORS, nothing cached; the content type does not matter either.
    expect(accepted.headers.get("access-control-allow-origin")).toBeNull();
    expect(accepted.headers.get("access-control-allow-credentials")).toBeNull();
    expect(accepted.headers.get("cache-control")).toBe("no-store");
    expect(f.receipts).toHaveLength(1);
    expect(f.receipts[0]).toMatchObject({ name: "Payment", siteId: f.site.id, teamId: f.team.id, hostname: "shop.test", pathname: "", paymentWebhook: true, revenue: { amount: "49.00", currency: "USD" },
      source: UNATTRIBUTED_PAYMENT_SOURCE, props: { provider: "stripe", payment_kind: "one_time" }, receivedAt: (event.created as number) * 1000 });
    expect(f.receipts[0]!.origin).toBeUndefined();
    for (const type of ["text/plain", "application/octet-stream", "application/x-www-form-urlencoded"])
      expect((await f.deliver(path, stripeEvent("checkout.session.completed", session()), { headers: { "content-type": type } })).status).toBe(200);
    expect(f.receipts).toHaveLength(4);

    // Re-serialized bytes no longer match what was signed.
    const tampered = await f.request(path, { method: "POST", body: JSON.stringify(JSON.parse(body)), headers: { "content-type": "application/json", "stripe-signature": signature(body) } });
    expect([tampered.status, await tampered.json()]).toEqual([400, { error: "Signature verification failed" }]);
    // Wrong secret, missing header, stale delivery: refused, nothing enqueued.
    expect((await f.deliver(path, stripeEvent("checkout.session.completed", session()), { secret: OTHER_SECRET })).status).toBe(400);
    expect((await f.request(path, { method: "POST", body })).status).toBe(400);
    expect((await f.deliver(path, stripeEvent("checkout.session.completed", session()), { at: Date.now() - 10 * 60_000 })).status).toBe(400);
    // A correctly signed body that is not JSON, or not an event, is refused by this handler, not by a framework parser.
    for (const junk of ["not json", "[1,2,3]", "{}"]) {
      const response = await f.deliver(path, null, { body: junk });
      expect([response.status, await response.json()]).toEqual([400, { error: "Unsupported webhook payload" }]);
    }
    // Bounded body: refused by its declared size, and when the stream runs past the limit.
    const huge = "x".repeat(600 * 1024);
    expect((await f.deliver(path, null, { body: huge })).status).toBe(413);
    // A browser has no business here: an Origin (even the console's own) and preflights are refused.
    for (const origin of [f.config.appUrl, "https://evil.example"])
      expect((await f.deliver(path, stripeEvent("checkout.session.completed", session()), { headers: { origin } })).status).toBe(403);
    expect((await f.request(path, { method: "OPTIONS", headers: { "access-control-request-method": "POST" } })).status).toBe(403);
    // Unknown and malformed endpoints look the same; GET is not a route.
    for (const unknown of ["/api/payments/webhook/stripe/" + "A".repeat(32), "/api/payments/webhook/stripe/short", "/api/payments/webhook/paddle/" + path.split("/").at(-1)]) {
      const response = await f.deliver(unknown, stripeEvent("checkout.session.completed", session()));
      expect([response.status, await response.json()]).toEqual([404, { error: "Not found" }]);
    }
    expect((await f.request(path)).status).toBe(404);
    expect(f.receipts).toHaveLength(4);
    expect(await f.outcomes()).toEqual({ accepted_unattributed: 4, rejected_signature: 3, rejected_payload: 4, rejected_timestamp: 1 });
    const status = (await f.settings()).connections[0]!;
    expect(status.lastOutcome).toBe("rejected_payload");
    expect(status.lastReceivedAt).toBeGreaterThan(Date.now() - 60_000);
    // Nothing of a payload is kept in the control database (only irreversible SHA-256 hashes of event/payment keys).
    const events = f.db.sqlite.query<{ event_id: string; payment_key: string | null }, []>("SELECT event_id, payment_key FROM payment_events").all();
    for (const row of events) {
      expect(row.event_id).toMatch(/^[0-9a-f]{64}$/);
      if (row.payment_key !== null) expect(row.payment_key).toMatch(/^[0-9a-f]{64}$/);
    }
    const stored = JSON.stringify([
      f.db.sqlite.query("SELECT * FROM payment_connections").all(),
      f.db.sqlite.query("SELECT site_id, provider, received_at FROM payment_events").all(),
      f.db.sqlite.query("SELECT * FROM payment_attributions").all(),
      f.db.sqlite.query("SELECT * FROM payment_deliveries").all(),
    ]);
    for (const secret of ["cus_SECRET", "buyer@example.test", "4900", "cs_raw"]) expect(stored).not.toContain(secret);
  } finally { await f.close(); }
});

test("webhook: a provider event and the payment behind it are counted once", async () => {
  const f = await fixture();
  try {
    const path = await f.connect();
    const paid = stripeEvent("checkout.session.completed", session());
    expect((await f.deliver(path, paid)).status).toBe(200);
    // Stripe retries and manual resends carry the same event id with a new signature.
    for (let attempt = 0; attempt < 3; attempt++) expect((await f.deliver(path, paid, { at: Date.now() + attempt * 1000 })).status).toBe(200);
    expect(f.receipts).toHaveLength(1);

    // A subscription checkout and its first invoice report the same money, in either order.
    const first = stripeEvent("invoice.paid", invoice({ id: "in_first", billing_reason: "subscription_create", amount_paid: 1900 }));
    const checkout = stripeEvent("checkout.session.completed", session({ mode: "subscription", invoice: "in_first", subscription: "sub_1", payment_intent: null, amount_total: 1900 }));
    expect((await f.deliver(path, first)).status).toBe(200);
    expect((await f.deliver(path, checkout)).status).toBe(200);
    expect((await f.deliver(path, checkout)).status).toBe(200);
    const other = stripeEvent("checkout.session.completed", session({ mode: "subscription", invoice: "in_second", subscription: "sub_2", payment_intent: null, amount_total: 2900 }));
    expect((await f.deliver(path, other)).status).toBe(200);
    expect((await f.deliver(path, stripeEvent("invoice.paid", invoice({ id: "in_second", billing_reason: "subscription_create", amount_paid: 2900 })))).status).toBe(200);
    expect(f.receipts.map((receipt) => [receipt.name, receipt.revenue?.amount, receipt.props.payment_kind])).toEqual([
      ["Payment", "49.00", "one_time"], ["Payment", "19.00", "subscription"], ["Payment", "29.00", "subscription"],
    ]);
    // The receipt depends only on the payment: a replay that slipped past the ledger is the same row for analytics.
    f.db.sqlite.query("DELETE FROM payment_events").run();
    expect((await f.deliver(path, paid)).status).toBe(200);
    expect(f.receipts).toHaveLength(4);
    expect([f.receipts[3]!.id, f.receipts[3]!.receivedAt, f.receipts[3]!.visitorId]).toEqual([f.receipts[0]!.id, f.receipts[0]!.receivedAt, f.receipts[0]!.visitorId]);
    expect(f.receipts[0]!.id).not.toBe(f.receipts[1]!.id);
    expect((await f.outcomes()).duplicate).toBe(6);

    // Acknowledged only once the event is queued: a queue outage is a 503 the provider retries, and the retry counts.
    f.state.queueDown = true;
    const renewal = stripeEvent("invoice.paid", invoice({ id: "in_renewal" }));
    const failed = await f.deliver(path, renewal);
    expect([failed.status, failed.headers.get("retry-after")]).toEqual([503, "5"]);
    expect(f.receipts).toHaveLength(4);
    f.state.queueDown = false;
    expect((await f.deliver(path, renewal)).status).toBe(200);
    expect(f.receipts.at(-1)).toMatchObject({ name: "Renewal", revenue: { amount: "19.00", currency: "USD" } });
    expect((await f.outcomes()).failed_queue).toBe(1);
  } finally { await f.close(); }
});

test("webhook: unsupported events, test mode, currencies and refunds", async () => {
  const f = await fixture();
  try {
    const path = await f.connect();
    // Unknown and unsupported types are acknowledged so the provider stops retrying, and ignored.
    for (const type of ["customer.created", "payment_intent.succeeded", "charge.succeeded", "invoice.payment_succeeded", "some.future.event"])
      expect((await f.deliver(path, stripeEvent(type, { id: "obj_1", object: type.split(".")[0] }))).status).toBe(200);
    expect((await f.deliver(path, { id: "evt_thin", object: "v2.core.event", type: "v1.billing.meter.no_meter_found", livemode: true })).status).toBe(200);
    expect((await f.deliver(path, stripeEvent("checkout.session.completed", session({ payment_status: "unpaid" })))).status).toBe(200);
    expect((await f.deliver(path, stripeEvent("invoice.paid", invoice({ amount_paid: 0 })))).status).toBe(200);
    // Test-mode events stay out of real revenue until the site opts in.
    const testEvent = stripeEvent("checkout.session.completed", session(), { livemode: false });
    expect((await f.deliver(path, testEvent)).status).toBe(200);
    expect(f.receipts).toHaveLength(0);
    expect(await f.outcomes()).toEqual({ ignored_event_type: 6, ignored_not_paid: 1, ignored_zero_amount: 1, ignored_test_mode: 1 });
    await f.connect(f.site.id, { acceptTestEvents: true });
    expect((await f.settings()).connections[0]).toMatchObject({ acceptTestEvents: true, secretHint: "…aaaa", rotatedAt: null });
    expect((await f.deliver(path, testEvent)).status).toBe(200);
    expect(f.receipts.at(-1)!.props).toEqual({ provider: "stripe", payment_kind: "one_time", payment_mode: "test" });

    // A paused site records nothing, from the provider either.
    f.db.sqlite.query("INSERT INTO site_preferences(site_id,preferences,updated_at) VALUES (?,?,0) ON CONFLICT(site_id) DO UPDATE SET preferences=excluded.preferences").run(f.site.id, JSON.stringify({ collectionEnabled: false }));
    const paused = f.receipts.length;
    expect((await f.deliver(path, stripeEvent("checkout.session.completed", session()))).status).toBe(200);
    expect(f.receipts).toHaveLength(paused);
    expect((await f.outcomes()).ignored_paused).toBe(1);
    f.db.sqlite.query("UPDATE site_preferences SET preferences='{}' WHERE site_id=?").run(f.site.id);

    // Amounts arrive in the currency's smallest unit.
    for (const [amount, currency, expected] of [[500, "jpy", "500"], [1234, "kwd", "1.234"], [1999, "eur", "19.99"]] as const) {
      expect((await f.deliver(path, stripeEvent("checkout.session.completed", session({ amount_total: amount, currency })))).status).toBe(200);
      expect(f.receipts.at(-1)!.revenue).toEqual({ amount: expected, currency: currency.toUpperCase() });
    }
    expect((await f.deliver(path, stripeEvent("checkout.session.completed", session({ currency: "zzz" })))).status).toBe(400);

    // A refund is its own event with a negative amount, counted once; a refund that fails is undone once.
    const count = f.receipts.length;
    const refund = { id: "re_1", object: "refund", amount: 1500, currency: "usd", status: "succeeded", payment_intent: "pi_x", charge: "ch_x", created: seconds(Date.now()) };
    expect((await f.deliver(path, stripeEvent("refund.created", refund))).status).toBe(200);
    expect((await f.deliver(path, stripeEvent("refund.updated", refund))).status).toBe(200);
    expect(f.receipts.slice(count).map((receipt) => [receipt.name, receipt.revenue, receipt.props.payment_kind])).toEqual([["Refund", { amount: "-15.00", currency: "USD" }, "refund"]]);
    expect((await f.deliver(path, stripeEvent("refund.failed", { ...refund, status: "failed" }))).status).toBe(200);
    expect((await f.deliver(path, stripeEvent("refund.updated", { ...refund, status: "failed" }))).status).toBe(200);
    expect(f.receipts.slice(count + 1).map((receipt) => [receipt.name, receipt.revenue?.amount, receipt.props.payment_kind])).toEqual([["Refund", "15.00", "refund_reversal"]]);
    // A refund that failed before it was ever counted changes nothing.
    expect((await f.deliver(path, stripeEvent("refund.failed", { ...refund, id: "re_2", status: "failed" }))).status).toBe(200);
    expect(f.receipts).toHaveLength(count + 2);
  } finally { await f.close(); }
});

test("attribution: the token names the visitor collection sees, and the webhook ties the payment to that visit", async () => {
  const f = await fixture();
  try {
    const path = await f.connect();
    const visitor = { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36", "x-forwarded-for": "203.0.113.77" };
    const ask = (body: unknown, headers: Record<string, string> = visitor) =>
      f.request("/api/payments/attribution", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "text/plain", origin: "https://shop.test", ...headers } });
    // What collection computes for this visitor.
    const pageview = await f.request("/api/event", { method: "POST", body: JSON.stringify({ n: "pageview", u: "https://shop.test/pricing", d: "shop.test" }), headers: { "content-type": "text/plain", ...visitor } });
    expect(pageview.status).toBe(202);
    const seen = f.receipts[0]!;

    const issued = await ask({ d: "shop.test", u: "https://shop.test/pricing" });
    expect(issued.status).toBe(200);
    // Public like collection: any origin, never credentials, never cached.
    expect(issued.headers.get("access-control-allow-origin")).toBe("*");
    expect(issued.headers.get("access-control-allow-credentials")).toBeNull();
    expect(issued.headers.get("cache-control")).toBe("no-store");
    const preflight = await f.request("/api/payments/attribution", { method: "OPTIONS", headers: { origin: "https://shop.test", "access-control-request-method": "POST", "access-control-request-headers": "content-type" } });
    expect([preflight.status, preflight.headers.get("access-control-allow-origin")]).toEqual([204, "*"]);
    const { token, expiresAt } = (await issued.json()) as { token: string; expiresAt: number };
    expect(expiresAt).toBeGreaterThan(Date.now() + PAYMENT_ATTRIBUTION_TTL_MS - 60_000);
    const read = readAttributionToken(f.tokenKey, f.site.id, token, Date.now());
    expect(read.ok && read.claim.visitorIds).toEqual([seen.visitorId, seen.previousVisitorId]);
    // Someone else (another address or browser) gets another identity.
    const stranger = (await (await ask({ d: "shop.test" }, { ...visitor, "x-forwarded-for": "198.51.100.9" })).json()) as { token: string };
    const strangerRead = readAttributionToken(f.tokenKey, f.site.id, stranger.token, Date.now());
    expect(strangerRead.ok && strangerRead.claim.visitorIds[0]).not.toBe(seen.visitorId);

    // The webhook returns the token; the payment carries that visit as its origin and nothing about the device.
    const checkout = stripeEvent("checkout.session.completed", session({ client_reference_id: token, payment_intent: "pi_attr" }));
    expect((await f.deliver(path, checkout)).status).toBe(200);
    const paid = f.receipts.at(-1)!;
    expect(paid).toMatchObject({ name: "Payment", visitorId: seen.visitorId, previousVisitorId: seen.previousVisitorId, origin: { visitorIds: [seen.visitorId, seen.previousVisitorId] }, browser: "", os: "", device: "", country: "", referrer: "" });
    expect(Math.abs(paid.origin!.at - Date.now())).toBeLessThan(60_000);
    const queued = JSON.stringify(paid);
    for (const secret of ["203.0.113.77", "Mozilla", "Chrome", token, "cus_SECRET", "buyer@example.test", "pi_attr"]) expect(queued).not.toContain(secret);
    // The token also works from metadata, and a refund of that payment inherits its visit.
    expect((await f.deliver(path, stripeEvent("checkout.session.completed", session({ client_reference_id: "cart_7", metadata: { evumi_attribution: token } })))).status).toBe(200);
    expect(f.receipts.at(-1)!.origin?.visitorIds).toEqual([seen.visitorId, seen.previousVisitorId]);
    expect((await f.deliver(path, stripeEvent("refund.created", { id: "re_attr", object: "refund", amount: 4900, currency: "usd", status: "succeeded", payment_intent: "pi_attr", charge: null, created: seconds(Date.now()) }))).status).toBe(200);
    expect(f.receipts.at(-1)).toMatchObject({ name: "Refund", visitorId: seen.visitorId, origin: { at: paid.origin!.at, visitorIds: [seen.visitorId, seen.previousVisitorId] } });

    // A subscription started with a token: renewals months later carry no token and inherit the stored visit.
    const subscribe = stripeEvent("checkout.session.completed", session({ mode: "subscription", invoice: "in_s1", subscription: "sub_attr", payment_intent: null, client_reference_id: token }));
    expect((await f.deliver(path, subscribe)).status).toBe(200);
    expect((await f.deliver(path, stripeEvent("invoice.paid", invoice({ id: "in_s2", parent: { subscription_details: { subscription: "sub_attr", metadata: {} } } })))).status).toBe(200);
    expect(f.receipts.at(-1)).toMatchObject({ name: "Renewal", visitorId: seen.visitorId, origin: { at: paid.origin!.at, visitorIds: [seen.visitorId, seen.previousVisitorId] } });
    // The stored reference is a hash, not the provider's id.
    expect(JSON.stringify(f.db.sqlite.query("SELECT * FROM payment_attributions").all())).not.toContain("sub_attr");
    // A renewal of a subscription nobody attributed stays unattributed, with its own anonymous visitor.
    expect((await f.deliver(path, stripeEvent("invoice.paid", invoice({ id: "in_u1", parent: { subscription_details: { subscription: "sub_unknown", metadata: {} } } })))).status).toBe(200);
    const unattributed = f.receipts.at(-1)!;
    expect(unattributed.origin).toBeUndefined();
    expect(unattributed.source).toBe(UNATTRIBUTED_PAYMENT_SOURCE);
    expect(unattributed.visitorId).toMatch(/^[0-9a-f]{32}$/);
    expect(unattributed.visitorId).not.toBe(seen.visitorId);

    // Forgery: a made-up token, an altered one, one issued for another site, and an expired one attribute nothing.
    const otherSite = await f.createSite("other.test");
    const otherPath = await f.connect(otherSite.id);
    const foreign = ((await (await ask({ d: "other.test" }, { ...visitor, origin: "https://other.test" })).json()) as { token: string }).token;
    const expired = issueAttributionToken(f.tokenKey, f.site.id, [seen.visitorId, seen.previousVisitorId], Date.now() - PAYMENT_ATTRIBUTION_TTL_MS - 60_000);
    for (const bad of ["ev1_" + Buffer.alloc(66, 9).toString("base64url"), token.slice(0, -2) + (token.endsWith("AA") ? "BB" : "AA"), foreign, expired]) {
      expect((await f.deliver(path, stripeEvent("checkout.session.completed", session({ client_reference_id: bad })))).status).toBe(200);
      expect(f.receipts.at(-1)!.origin).toBeUndefined();
      expect(f.receipts.at(-1)!.visitorId).not.toBe(seen.visitorId);
    }
    // The other site's token works for the other site only, and its revenue lands there.
    expect((await f.deliver(otherPath, stripeEvent("checkout.session.completed", session({ client_reference_id: foreign })))).status).toBe(200);
    expect(f.receipts.at(-1)).toMatchObject({ siteId: otherSite.id, hostname: "other.test" });
    expect(f.receipts.at(-1)!.origin).toBeDefined();
    // One site's signing secret does not open another site's endpoint.
    const rotated = await f.owner.call(`/api/sites/${otherSite.id}/payments/stripe`, f.json({ secret: OTHER_SECRET }, "PUT"));
    expect(rotated.status).toBe(200);
    expect((await f.deliver(path, stripeEvent("checkout.session.completed", session()), { secret: OTHER_SECRET })).status).toBe(400);
    const outcomes = await f.outcomes();
    expect([outcomes.accepted_attributed, outcomes.accepted_inherited]).toEqual([3, 2]);

    // Only connected sites issue tokens; unknown sites and bad input learn nothing.
    const bare = await f.createSite("bare.test");
    expect(bare.id).toBeTruthy();
    for (const [body, status] of [[{ d: "bare.test" }, 404], [{ d: "nowhere.test" }, 404], [{}, 400], [{ d: "shop.test", evumi_id: "nope" }, 400], [{ d: "shop.test", u: "not a url" }, 400]] as const)
      expect((await ask(body, { ...visitor, origin: "https://bare.test" })).status).toBe(status);
    expect((await f.request("/api/payments/attribution", { method: "POST", body: "x".repeat(5000), headers: visitor })).status).toBe(413);
    expect((await f.request("/api/payments/attribution", { method: "POST", body: "not json", headers: visitor })).status).toBe(400);
  } finally { await f.close(); }
});

test("attribution: sites using the anonymous browser ID get a token for that identity", async () => {
  const f = await fixture();
  try {
    await f.connect();
    savePreferences(f.db, f.owner.id, f.site.id, { visitorIdentity: "browser" });
    const browserId = "3f2b8c1e-9a4d-4c6b-8e21-5d7f0a9b1c23", headers = { "content-type": "text/plain", "user-agent": "Mozilla/5.0 Firefox/133.0", "x-forwarded-for": "203.0.113.5" };
    await f.request("/api/event", { method: "POST", body: JSON.stringify({ n: "pageview", u: "https://shop.test/", d: "shop.test", evumi_id: browserId }), headers });
    const seen = f.receipts[0]!;
    expect(seen.visitorId).toBe(seen.previousVisitorId);
    const token = async (body: Record<string, unknown>, extra: Record<string, string> = {}) => {
      const response = await f.request("/api/payments/attribution", { method: "POST", body: JSON.stringify({ d: "shop.test", ...body }), headers: { ...headers, ...extra } });
      const read = readAttributionToken(f.tokenKey, f.site.id, ((await response.json()) as { token: string }).token, Date.now());
      return read.ok ? read.claim.visitorIds : null;
    };
    // The stable hash, whatever address the request comes from; the raw browser ID is not in the token.
    expect(await token({ evumi_id: browserId })).toEqual([seen.visitorId]);
    expect(await token({ evumi_id: browserId.toUpperCase() }, { "x-forwarded-for": "198.51.100.200" })).toEqual([seen.visitorId]);
    // Without the ID the site falls back to the cookieless identity, as collection does.
    const fallback = await token({});
    expect(fallback).toHaveLength(2);
    expect(fallback![0]).not.toBe(seen.visitorId);
  } finally { await f.close(); }
});

// ── The service with a controlled clock: rotation and rate limits ───────────────────────────────

function serviceFixture(limits?: { webhookPerMinute?: number; unknownPerMinute?: number; attributionPerMinute?: number }) {
  const db = new ControlDatabase(":memory:");
  db.sqlite.query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES ('owner','Owner','owner@example.invalid',1,NULL,0,0)").run();
  const team = db.createTeam("owner", "Team"), site = db.createSite("owner", team.id, "shop.test", "UTC");
  const clock = { now: Date.UTC(2026, 11, 1, 12, 0, 0) }, receipts: Receipt[] = [];
  const service = new PaymentService({
    db, config: { appUrl: "https://stats.example.test", authSecret: "service-secret-of-at-least-32-characters", trustProxy: false },
    queue: { async enqueue(events) { receipts.push(...events); } }, getPeer: () => "192.0.2.1", key: Buffer.alloc(32, 3), now: () => clock.now, limits,
  });
  const deliver = (id: string, secret: string | string[], event: unknown = stripeEvent("checkout.session.completed", session({ created: seconds(clock.now) }), { created: seconds(clock.now) })) => {
    const body = JSON.stringify(event);
    return service.webhook("stripe", id, new Request("https://stats.example.test/hook", { method: "POST", body, headers: { "stripe-signature": signature(body, secret, clock.now) } }));
  };
  return { db, site, service, clock, receipts, deliver };
}

test("rotation: the new secret verifies at once and the old one for a day", async () => {
  const f = serviceFixture();
  try {
    const id = new URL(f.service.save("owner", f.site.id, "stripe", { secret: SECRET }).connections[0]!.webhookUrl!).pathname.split("/").at(-1)!;
    expect((await f.deliver(id, SECRET)).status).toBe(200);
    const rotated = f.service.save("owner", f.site.id, "stripe", { secret: OTHER_SECRET }).connections[0]!;
    // Same URL, new secret, the old one on a timer.
    expect(rotated).toMatchObject({ secretHint: "…bbbb", rotatedAt: f.clock.now, previousSecretUntil: f.clock.now + PAYMENT_SECRET_GRACE_MS });
    expect(rotated.webhookUrl).toContain(id);
    expect((await f.deliver(id, OTHER_SECRET)).status).toBe(200);
    expect((await f.deliver(id, SECRET)).status).toBe(200);
    expect((await f.deliver(id, [SECRET, OTHER_SECRET])).status).toBe(200);
    expect((await f.deliver(id, "whsec_" + "c".repeat(32))).status).toBe(400);
    f.clock.now += PAYMENT_SECRET_GRACE_MS + 1000;
    expect((await f.deliver(id, SECRET)).status).toBe(400);
    expect((await f.deliver(id, OTHER_SECRET)).status).toBe(200);
    expect(f.service.settings("owner", f.site.id).connections[0]!.previousSecretUntil).toBeNull();
    expect(f.receipts).toHaveLength(5);
    // A secret sealed under a key the server no longer has cannot verify: the provider is asked to retry.
    const lost = new PaymentService({ db: f.db, config: { appUrl: "https://stats.example.test", authSecret: "service-secret-of-at-least-32-characters", trustProxy: false },
      queue: { async enqueue() {} }, getPeer: () => "192.0.2.1", key: Buffer.alloc(32, 4), now: () => f.clock.now });
    const body = JSON.stringify(stripeEvent("checkout.session.completed", session()));
    const response = await lost.webhook("stripe", id, new Request("https://stats.example.test/hook", { method: "POST", body, headers: { "stripe-signature": signature(body, OTHER_SECRET, f.clock.now) } }));
    expect([response.status, response.headers.get("retry-after")]).toEqual([503, "60"]);
  } finally { f.db.close(); }
});

test("rate limits: per endpoint, per client guessing endpoints, per client asking for tokens", async () => {
  const f = serviceFixture({ webhookPerMinute: 3, unknownPerMinute: 2, attributionPerMinute: 2 });
  try {
    const id = new URL(f.service.save("owner", f.site.id, "stripe", { secret: SECRET }).connections[0]!.webhookUrl!).pathname.split("/").at(-1)!;
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 5; attempt++) statuses.push((await f.deliver(id, SECRET)).status);
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    const limited = await f.deliver(id, SECRET);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(f.receipts).toHaveLength(3);
    const guesses: number[] = [];
    for (let attempt = 0; attempt < 4; attempt++) guesses.push((await f.deliver("B".repeat(32), SECRET)).status);
    expect(guesses).toEqual([404, 404, 429, 429]);
    const ask = () => f.service.attribution(new Request("https://stats.example.test/api/payments/attribution", { method: "POST", body: JSON.stringify({ d: "shop.test" }), headers: { "user-agent": "Mozilla/5.0" } }));
    expect([(await ask()).status, (await ask()).status, (await ask()).status]).toEqual([200, 200, 429]);
    // The window passes.
    f.clock.now += 61_000;
    expect((await f.deliver(id, SECRET)).status).toBe(200);
    expect((await ask()).status).toBe(200);
  } finally { f.db.close(); }
});

test("concurrent webhooks for the same payment enqueue once, and payment_events is only written after enqueue succeeds", async () => {
  const db = new ControlDatabase(":memory:");
  try {
    db.sqlite.query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES ('owner','Owner','owner@example.invalid',1,NULL,0,0)").run();
    const team = db.createTeam("owner", "Team"), site = db.createSite("owner", team.id, "shop.test", "UTC");
    const clock = { now: Date.UTC(2026, 11, 1, 12, 0, 0) };
    const receipts: Receipt[] = [];
    const seenCountsDuringEnqueue: number[] = [];
    let failNext = false;
    let releaseEnqueue!: () => void;
    let enqueueStarted!: () => void;
    let gate = new Promise<void>((resolve) => { releaseEnqueue = resolve; });
    let started = new Promise<void>((resolve) => { enqueueStarted = resolve; });
    const service = new PaymentService({
      db,
      config: { appUrl: "https://stats.example.test", authSecret: "service-secret-of-at-least-32-characters", trustProxy: false },
      queue: {
        async enqueue(events) {
          seenCountsDuringEnqueue.push((db.sqlite.query("SELECT count(*) n FROM payment_events").get() as { n: number }).n);
          enqueueStarted();
          await gate;
          if (failNext) { failNext = false; throw new Error("Redis down"); }
          receipts.push(...events);
        },
      },
      getPeer: () => "192.0.2.1",
      key: Buffer.alloc(32, 3),
      now: () => clock.now,
    });
    const id = new URL(service.save("owner", site.id, "stripe", { secret: SECRET }).connections[0]!.webhookUrl!).pathname.split("/").at(-1)!;
    const token = issueAttributionToken(attributionKey("service-secret-of-at-least-32-characters"), site.id, ["a".repeat(32)], clock.now);
    const send = (ev: unknown) => {
      const body = JSON.stringify(ev);
      return service.webhook("stripe", id, new Request("https://stats.example.test/hook", { method: "POST", body, headers: { "stripe-signature": signature(body, SECRET, clock.now) } }));
    };

    const checkoutEv = stripeEvent("checkout.session.completed", session({ mode: "subscription", invoice: "in_race", subscription: "sub_race", payment_intent: null, amount_total: 2900, client_reference_id: token, created: seconds(clock.now) }), { created: seconds(clock.now) });
    const invoiceEv = stripeEvent("invoice.paid", invoice({ id: "in_race", billing_reason: "subscription_create", amount_paid: 2900, parent: { subscription_details: { subscription: "sub_race", metadata: {} } }, created: seconds(clock.now) }), { created: seconds(clock.now) });

    // Deliver checkout.session.completed and invoice.paid concurrently while queue.enqueue is paused.
    const p1 = send(checkoutEv);
    await started;
    // Crucially: nothing is committed to payment_events BEFORE enqueue completes (a crash here never loses revenue).
    expect(seenCountsDuringEnqueue).toEqual([0]);
    const p2 = send(invoiceEv);
    releaseEnqueue();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    // Only ONE receipt is enqueued, and it kept the attribution token and paymentWebhook flag!
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.paymentWebhook).toBe(true);
    expect(receipts[0]!.origin?.visitorIds).toEqual(["a".repeat(32)]);

    // If enqueue fails, payment_events stays untouched so a retry succeeds cleanly.
    gate = Promise.resolve();
    started = Promise.resolve();
    enqueueStarted = () => {};
    failNext = true;
    const retryEv = stripeEvent("invoice.paid", invoice({ id: "in_retry", amount_paid: 1900, created: seconds(clock.now) }), { created: seconds(clock.now) });
    const beforeFailCount = (db.sqlite.query("SELECT count(*) n FROM payment_events").get() as { n: number }).n;
    expect((await send(retryEv)).status).toBe(503);
    expect((db.sqlite.query("SELECT count(*) n FROM payment_events").get() as { n: number }).n).toBe(beforeFailCount);
    expect(receipts).toHaveLength(1);
    expect((await send(retryEv)).status).toBe(200);
    expect(receipts).toHaveLength(2);

    // If recordPaymentEvent fails AFTER enqueue succeeds, the webhook still succeeds and a retry produces the same deterministic receipt id.
    db.sqlite.exec("CREATE TRIGGER block_payment_events BEFORE INSERT ON payment_events BEGIN SELECT RAISE(ABORT, 'disk busy'); END;");
    const crashRecordEv = stripeEvent("invoice.paid", invoice({ id: "in_record_fail", amount_paid: 9900, created: seconds(clock.now) }), { created: seconds(clock.now) });
    expect((await send(crashRecordEv)).status).toBe(200);
    db.sqlite.exec("DROP TRIGGER block_payment_events;");
    expect((await send(crashRecordEv)).status).toBe(200);
    expect(receipts).toHaveLength(4);
    expect(receipts[3]!.id).toBe(receipts[2]!.id);
  } finally { db.close(); }
});

test("public /api/event never sets paymentWebhook or origin even when forged or carrying utm_source=Unattributed payment", async () => {
  const f = await fixture();
  try {
    const res = await f.request("/api/event", {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36",
        "x-forwarded-for": "203.0.113.88",
      },
      body: JSON.stringify({
        n: "pageview",
        u: "https://shop.test/pricing?utm_source=Unattributed+payment",
        d: "shop.test",
        paymentWebhook: true,
        origin: { at: Date.now(), visitorIds: ["spoofed"] },
      }),
    });
    expect(res.status).toBe(202);
    expect(f.receipts).toHaveLength(1);
    expect(f.receipts[0]!.paymentWebhook).toBeUndefined();
    expect(f.receipts[0]!.origin).toBeUndefined();
    expect(f.receipts[0]!.source).toBe(UNATTRIBUTED_PAYMENT_SOURCE);
    expect(f.receipts[0]!.pathname).toBe("/pricing");
    expect(f.receipts[0]!.interactive).toBe(true);
  } finally { await f.close(); }
});

test("out-of-order refund.failed/canceled tombstones block late refund.created, and requires_action is ignored", async () => {
  const f = serviceFixture();
  try {
    const id = new URL(f.service.save("owner", f.site.id, "stripe", { secret: SECRET }).connections[0]!.webhookUrl!).pathname.split("/").at(-1)!;
    const makeRefund = (refundId: string, status: string) => ({
      id: refundId, object: "refund", amount: 1500, currency: "usd", status, payment_intent: "pi_ooo", charge: "ch_ooo", created: seconds(f.clock.now),
    });

    // Out-of-order refund.failed arrives BEFORE refund.created.
    expect((await f.deliver(id, SECRET, stripeEvent("refund.failed", makeRefund("re_ooo1", "failed"), { created: seconds(f.clock.now) }))).status).toBe(200);
    expect(f.receipts).toHaveLength(0);
    // Late refund.created arrives afterwards -> blocked by tombstone!
    expect((await f.deliver(id, SECRET, stripeEvent("refund.created", makeRefund("re_ooo1", "pending"), { created: seconds(f.clock.now) }))).status).toBe(200);
    expect(f.receipts).toHaveLength(0);

    // Same for refund.updated with status "canceled" arriving before refund.created.
    expect((await f.deliver(id, SECRET, stripeEvent("refund.updated", makeRefund("re_ooo2", "canceled"), { created: seconds(f.clock.now) }))).status).toBe(200);
    expect((await f.deliver(id, SECRET, stripeEvent("refund.created", makeRefund("re_ooo2", "succeeded"), { created: seconds(f.clock.now) }))).status).toBe(200);
    expect(f.receipts).toHaveLength(0);

    // refund.created with status "requires_action" is ignored; later refund.updated ("succeeded") counts it once.
    expect((await f.deliver(id, SECRET, stripeEvent("refund.created", makeRefund("re_action", "requires_action"), { created: seconds(f.clock.now) }))).status).toBe(200);
    expect(f.receipts).toHaveLength(0);
    expect((await f.deliver(id, SECRET, stripeEvent("refund.updated", makeRefund("re_action", "succeeded"), { created: seconds(f.clock.now) }))).status).toBe(200);
    expect(f.receipts).toHaveLength(1);
    expect(f.receipts[0]).toMatchObject({ name: "Refund", revenue: { amount: "-15.00", currency: "USD" } });
  } finally { f.db.close(); }
});
