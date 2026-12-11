import { randomBytes } from "node:crypto";
import type { PaymentDeliveryCount, PaymentDeliveryOutcome, PaymentProvider } from "@evumi/shared";
import type { ControlDatabase } from "./index";

/**
 * Payment-provider connections (one per site and provider) and what makes their webhooks safe to
 * replay. Nothing here stores a provider payload, a customer, an amount, an IP address or a
 * User-Agent:
 *
 * - payment_connections: the sealed signing secret(s) and the unguessable id in the webhook URL.
 *   A row without secrets only reserves the URL.
 * - payment_events: provider events already accepted, and the payment each one stood for, so a
 *   redelivery or a second event type for the same payment is counted once. Both are stored as
 *   hashes scoped to the site.
 * - payment_attributions: which anonymous visit started a subscription or payment, kept so a
 *   renewal or refund can inherit it. The reference is a hash of the provider's object id.
 * - payment_deliveries: per-day counts of delivery outcomes for the settings page.
 *
 * Idempotent, so upgrade tests that replay earlier migrations can run it again.
 */
export const paymentsMigration = String.raw`
CREATE TABLE IF NOT EXISTS payment_connections (
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  public_id TEXT NOT NULL UNIQUE,
  secrets TEXT NOT NULL,
  secret_hint TEXT NOT NULL,
  previous_until INTEGER,
  accept_test INTEGER NOT NULL DEFAULT 0 CHECK(accept_test IN (0,1)),
  created_at INTEGER NOT NULL,
  created_by TEXT REFERENCES user(id) ON DELETE SET NULL,
  rotated_at INTEGER,
  last_received_at INTEGER,
  last_outcome TEXT,
  PRIMARY KEY(site_id, provider)
);
CREATE TABLE IF NOT EXISTS payment_events (
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  payment_key TEXT,
  received_at INTEGER NOT NULL,
  PRIMARY KEY(site_id, provider, event_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS payment_events_key ON payment_events(site_id, provider, payment_key) WHERE payment_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS payment_events_received ON payment_events(received_at);
CREATE TABLE IF NOT EXISTS payment_attributions (
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  ref TEXT NOT NULL,
  visitor_ids TEXT NOT NULL,
  attributed_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(site_id, provider, ref)
);
CREATE TABLE IF NOT EXISTS payment_deliveries (
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  day TEXT NOT NULL,
  outcome TEXT NOT NULL,
  count INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  PRIMARY KEY(site_id, provider, day, outcome)
);`;

/** Redelivery is possible for 30 days (a manual resend); keep event ids well past that. */
export const PAYMENT_EVENT_RETENTION_MS = 120 * 86_400_000;
export const PAYMENT_DELIVERY_RETENTION_MS = 30 * 86_400_000;

export type PaymentConnectionRow = {
  siteId: string;
  teamId: string;
  domain: string;
  provider: PaymentProvider;
  publicId: string;
  secrets: string;
  secretHint: string;
  previousUntil: number | null;
  acceptTest: boolean;
  createdAt: number;
  rotatedAt: number | null;
  lastReceivedAt: number | null;
  lastOutcome: PaymentDeliveryOutcome | null;
};
type RawConnection = Omit<PaymentConnectionRow, "acceptTest"> & { acceptTest: number };
const connectionSelect = `SELECT c.site_id siteId,s.team_id teamId,s.domain,c.provider,c.public_id publicId,c.secrets,c.secret_hint secretHint,
  c.previous_until previousUntil,c.accept_test acceptTest,c.created_at createdAt,c.rotated_at rotatedAt,
  c.last_received_at lastReceivedAt,c.last_outcome lastOutcome FROM payment_connections c JOIN sites s ON s.id=c.site_id`;
const connection = (row: RawConnection | null): PaymentConnectionRow | null => row && { ...row, acceptTest: !!row.acceptTest };

export function paymentConnection(db: ControlDatabase, siteId: string, provider: PaymentProvider) {
  return connection(db.sqlite.query<RawConnection, [string, string]>(`${connectionSelect} WHERE c.site_id=? AND c.provider=?`).get(siteId, provider));
}
/** Resolves the id in a webhook URL. The id is the only thing a caller needs to know, so it is random and long. */
export function paymentConnectionByPublicId(db: ControlDatabase, provider: PaymentProvider, publicId: string) {
  return connection(db.sqlite.query<RawConnection, [string, string]>(`${connectionSelect} WHERE c.provider=? AND c.public_id=?`).get(provider, publicId));
}
/** Whether any provider of the site has a signing secret. A webhook URL that is only reserved does not count. */
export function hasPaymentConnection(db: ControlDatabase, siteId: string) {
  return !!db.sqlite.query("SELECT 1 FROM payment_connections WHERE site_id=? AND secrets!='' LIMIT 1").get(siteId);
}
export const newPaymentPublicId = () => randomBytes(24).toString("base64url");

/**
 * Creates the connection or replaces its secrets. The webhook id is kept when the connection
 * exists. Empty `secrets` reserves the webhook URL: the provider only issues a signing secret
 * once it has the URL, and nothing verifies until that secret is saved.
 */
export function savePaymentConnection(db: ControlDatabase, input: {
  siteId: string; provider: PaymentProvider; secrets: string; secretHint: string; previousUntil: number | null;
  acceptTest: boolean; userId: string; rotated: boolean; now: number;
}) {
  db.sqlite.query(`INSERT INTO payment_connections(site_id,provider,public_id,secrets,secret_hint,previous_until,accept_test,created_at,created_by)
    VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(site_id,provider) DO UPDATE SET secrets=excluded.secrets,secret_hint=excluded.secret_hint,
      previous_until=excluded.previous_until,accept_test=excluded.accept_test,rotated_at=CASE WHEN ? THEN ? ELSE rotated_at END`)
    .run(input.siteId, input.provider, newPaymentPublicId(), input.secrets, input.secretHint, input.previousUntil,
      input.acceptTest ? 1 : 0, input.now, input.userId, input.rotated ? 1 : 0, input.now);
}
export function setPaymentTestEvents(db: ControlDatabase, siteId: string, provider: PaymentProvider, acceptTest: boolean) {
  return db.sqlite.query("UPDATE payment_connections SET accept_test=? WHERE site_id=? AND provider=?").run(acceptTest ? 1 : 0, siteId, provider).changes > 0;
}
/**
 * Removes the connection and its delivery counts. Accepted event ids and stored attributions stay:
 * reconnecting must neither count an old delivery again nor forget who started a subscription.
 */
export function deletePaymentConnection(db: ControlDatabase, siteId: string, provider: PaymentProvider) {
  return db.sqlite.transaction(() => {
    db.sqlite.query("DELETE FROM payment_deliveries WHERE site_id=? AND provider=?").run(siteId, provider);
    return db.sqlite.query("DELETE FROM payment_connections WHERE site_id=? AND provider=?").run(siteId, provider).changes > 0;
  })();
}

export function paymentEventSeen(db: ControlDatabase, siteId: string, provider: PaymentProvider, eventId: string) {
  return !!db.sqlite.query("SELECT 1 FROM payment_events WHERE site_id=? AND provider=? AND event_id=?").get(siteId, provider, eventId);
}
export function paymentKeySeen(db: ControlDatabase, siteId: string, provider: PaymentProvider, key: string) {
  return !!db.sqlite.query("SELECT 1 FROM payment_events WHERE site_id=? AND provider=? AND payment_key=?").get(siteId, provider, key);
}
/**
 * Remembers an accepted provider event and, when it recorded revenue, the payment it stood for.
 * A second event for the same payment is remembered without the key.
 */
export function recordPaymentEvent(db: ControlDatabase, siteId: string, provider: PaymentProvider, eventId: string, key: string | null, now: number) {
  db.sqlite.transaction(() => {
    const taken = key !== null && paymentKeySeen(db, siteId, provider, key);
    db.sqlite.query("INSERT OR IGNORE INTO payment_events(site_id,provider,event_id,payment_key,received_at) VALUES (?,?,?,?,?)")
      .run(siteId, provider, eventId, taken ? null : key, now);
  }).immediate();
}

export type PaymentAttributionRow = { visitorIds: string[]; at: number };
export function paymentAttributionFor(db: ControlDatabase, siteId: string, provider: PaymentProvider, refs: string[]): PaymentAttributionRow | null {
  for (const ref of refs) {
    const row = db.sqlite.query<{ visitor_ids: string; attributed_at: number }, [string, string, string]>(
      "SELECT visitor_ids,attributed_at FROM payment_attributions WHERE site_id=? AND provider=? AND ref=?",
    ).get(siteId, provider, ref);
    if (row) return { visitorIds: JSON.parse(row.visitor_ids) as string[], at: row.attributed_at };
  }
  return null;
}
/** The first visit recorded for a reference wins: a later event must not move a subscription to another visitor. */
export function rememberPaymentAttribution(db: ControlDatabase, siteId: string, provider: PaymentProvider, refs: string[], value: PaymentAttributionRow, now: number) {
  const insert = db.sqlite.query("INSERT OR IGNORE INTO payment_attributions(site_id,provider,ref,visitor_ids,attributed_at,created_at) VALUES (?,?,?,?,?,?)");
  db.sqlite.transaction(() => {
    for (const ref of refs) insert.run(siteId, provider, ref, JSON.stringify(value.visitorIds), value.at, now);
  })();
}

const day = (at: number) => new Date(at).toISOString().slice(0, 10);
/** Counts one delivery. Only the outcome and the time are kept. */
export function recordPaymentDelivery(db: ControlDatabase, siteId: string, provider: PaymentProvider, outcome: PaymentDeliveryOutcome, now: number) {
  db.sqlite.transaction(() => {
    db.sqlite.query(`INSERT INTO payment_deliveries(site_id,provider,day,outcome,count,last_at) VALUES (?,?,?,?,1,?)
      ON CONFLICT(site_id,provider,day,outcome) DO UPDATE SET count=count+1,last_at=excluded.last_at`).run(siteId, provider, day(now), outcome, now);
    db.sqlite.query("UPDATE payment_connections SET last_received_at=?,last_outcome=? WHERE site_id=? AND provider=?").run(now, outcome, siteId, provider);
  })();
}
export function recentPaymentDeliveries(db: ControlDatabase, siteId: string, provider: PaymentProvider, now: number, days = 7): PaymentDeliveryCount[] {
  return db.sqlite.query<PaymentDeliveryCount, [string, string, string]>(
    "SELECT outcome,sum(count) count,max(last_at) lastAt FROM payment_deliveries WHERE site_id=? AND provider=? AND day>=? GROUP BY outcome ORDER BY count DESC,outcome",
  ).all(siteId, provider, day(now - (days - 1) * 86_400_000));
}
/** Drops event ids and delivery counts past their retention. Cheap enough to call on a timer or per delivery. */
export function prunePayments(db: ControlDatabase, now: number) {
  db.sqlite.query("DELETE FROM payment_events WHERE received_at<?").run(now - PAYMENT_EVENT_RETENTION_MS);
  db.sqlite.query("DELETE FROM payment_deliveries WHERE day<?").run(day(now - PAYMENT_DELIVERY_RETENTION_MS));
}
