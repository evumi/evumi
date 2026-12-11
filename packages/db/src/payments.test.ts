import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ControlDatabase, PAYMENT_DELIVERY_RETENTION_MS, PAYMENT_EVENT_RETENTION_MS, deletePaymentConnection, deleteSiteControl, hasPaymentConnection,
  paymentAttributionFor, paymentConnection, paymentConnectionByPublicId, paymentEventSeen, paymentKeySeen, paymentsVersion, prunePayments,
  recentPaymentDeliveries, recordPaymentDelivery, recordPaymentEvent, rememberPaymentAttribution, savePaymentConnection, setPaymentTestEvents,
} from "./index";

function fixture(path = ":memory:") {
  const db = new ControlDatabase(path);
  db.sqlite.query("INSERT OR IGNORE INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES ('owner','Owner','owner@example.invalid',1,NULL,0,0)").run();
  const team = db.createTeam("owner", "Team"), site = db.createSite("owner", team.id, `shop-${crypto.randomUUID().slice(0, 8)}.test`, "UTC");
  const connect = (secrets = "sealed", now = 1000) =>
    savePaymentConnection(db, { siteId: site.id, provider: "stripe", secrets, secretHint: "…abcd", previousUntil: null, acceptTest: false, userId: "owner", rotated: false, now });
  return { db, team, site, connect };
}

test("the payments migration is last, idempotent, and replays on an installation without its tables", () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-payments-db-")), path = join(dir, "control.sqlite");
  try {
    let db = new ControlDatabase(path);
    // Later migrations append after it (the crawler key flag, for one); it is the newest only until then.
    expect(paymentsVersion).toBeLessThanOrEqual((db.sqlite.query("SELECT max(version) version FROM schema_migrations").get() as { version: number }).version);
    // The previous release: no tables and no ledger entry.
    db.sqlite.exec(`DROP TABLE payment_deliveries; DROP TABLE payment_attributions; DROP TABLE payment_events; DROP TABLE payment_connections; DELETE FROM schema_migrations WHERE version=${paymentsVersion};`);
    db.close();
    for (let attempt = 0; attempt < 2; attempt++) {
      db = new ControlDatabase(path);
      for (const table of ["payment_connections", "payment_events", "payment_attributions", "payment_deliveries"])
        expect(db.sqlite.query(`SELECT count(*) n FROM ${table}`).get()).toEqual({ n: 0 });
      // A partially applied upgrade (tables present, ledger row missing) replays cleanly.
      db.sqlite.exec(`DELETE FROM schema_migrations WHERE version=${paymentsVersion};`);
      db.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a connection keeps its webhook id across secret changes and is found only by that id", () => {
  const f = fixture();
  try {
    expect(paymentConnection(f.db, f.site.id, "stripe")).toBeNull();
    // A reserved URL is not a connection yet.
    f.connect("");
    expect(hasPaymentConnection(f.db, f.site.id)).toBe(false);
    const reserved = paymentConnection(f.db, f.site.id, "stripe")!;
    expect(reserved.publicId).toMatch(/^[A-Za-z0-9_-]{32}$/);
    f.connect("sealed-1", 2000);
    savePaymentConnection(f.db, { siteId: f.site.id, provider: "stripe", secrets: "sealed-2", secretHint: "…wxyz", previousUntil: 9000, acceptTest: true, userId: "owner", rotated: true, now: 3000 });
    expect(paymentConnection(f.db, f.site.id, "stripe")).toMatchObject({
      publicId: reserved.publicId, secrets: "sealed-2", secretHint: "…wxyz", previousUntil: 9000, acceptTest: true, createdAt: 1000, rotatedAt: 3000,
      teamId: f.team.id, domain: f.site.domain, lastReceivedAt: null, lastOutcome: null,
    });
    expect(hasPaymentConnection(f.db, f.site.id)).toBe(true);
    expect(paymentConnectionByPublicId(f.db, "stripe", reserved.publicId)?.siteId).toBe(f.site.id);
    expect(paymentConnectionByPublicId(f.db, "stripe", reserved.publicId.slice(1) + "x")).toBeNull();
    expect(setPaymentTestEvents(f.db, f.site.id, "stripe", false)).toBe(true);
    expect(paymentConnection(f.db, f.site.id, "stripe")!.acceptTest).toBe(false);
    // Ids are per connection: another site's is different.
    const other = f.db.createSite("owner", f.team.id, "other.test", "UTC");
    savePaymentConnection(f.db, { siteId: other.id, provider: "stripe", secrets: "sealed", secretHint: "…abcd", previousUntil: null, acceptTest: false, userId: "owner", rotated: false, now: 1 });
    expect(paymentConnection(f.db, other.id, "stripe")!.publicId).not.toBe(reserved.publicId);
  } finally { f.db.close(); }
});

test("an event and the payment behind it are each remembered once; attribution keeps its first visit", () => {
  const f = fixture();
  try {
    f.connect();
    recordPaymentEvent(f.db, f.site.id, "stripe", "event-1", "payment-1", 1000);
    recordPaymentEvent(f.db, f.site.id, "stripe", "event-1", "payment-1", 2000);
    // A second event type for the same payment: remembered, without claiming the payment again.
    recordPaymentEvent(f.db, f.site.id, "stripe", "event-2", "payment-1", 3000);
    recordPaymentEvent(f.db, f.site.id, "stripe", "event-3", null, 4000);
    expect(f.db.sqlite.query("SELECT event_id,payment_key,received_at FROM payment_events ORDER BY event_id").all()).toEqual([
      { event_id: "event-1", payment_key: "payment-1", received_at: 1000 }, { event_id: "event-2", payment_key: null, received_at: 3000 }, { event_id: "event-3", payment_key: null, received_at: 4000 },
    ]);
    expect([paymentEventSeen(f.db, f.site.id, "stripe", "event-2"), paymentEventSeen(f.db, f.site.id, "stripe", "event-9")]).toEqual([true, false]);
    expect([paymentKeySeen(f.db, f.site.id, "stripe", "payment-1"), paymentKeySeen(f.db, f.site.id, "stripe", "payment-2")]).toEqual([true, false]);
    // The same ids on another site are another site's.
    const other = f.db.createSite("owner", f.team.id, "other.test", "UTC");
    expect(paymentEventSeen(f.db, other.id, "stripe", "event-1")).toBe(false);

    rememberPaymentAttribution(f.db, f.site.id, "stripe", ["sub", "invoice"], { visitorIds: ["a", "b"], at: 500 }, 1000);
    rememberPaymentAttribution(f.db, f.site.id, "stripe", ["sub", "charge"], { visitorIds: ["z"], at: 900 }, 2000);
    expect(paymentAttributionFor(f.db, f.site.id, "stripe", ["missing", "sub"])).toEqual({ visitorIds: ["a", "b"], at: 500 });
    expect(paymentAttributionFor(f.db, f.site.id, "stripe", ["charge"])).toEqual({ visitorIds: ["z"], at: 900 });
    expect(paymentAttributionFor(f.db, f.site.id, "stripe", ["missing"])).toBeNull();
    expect(paymentAttributionFor(f.db, other.id, "stripe", ["sub"])).toBeNull();
  } finally { f.db.close(); }
});

test("delivery outcomes are counted per day, shown for a week, and pruned with old event ids", () => {
  const f = fixture();
  try {
    f.connect();
    const day = 86_400_000, now = Date.UTC(2026, 11, 10, 12);
    for (const [outcome, at] of [["accepted_attributed", now], ["accepted_attributed", now - day], ["rejected_signature", now - 2 * day], ["duplicate", now - 8 * day]] as const)
      recordPaymentDelivery(f.db, f.site.id, "stripe", outcome, at);
    recordPaymentDelivery(f.db, f.site.id, "stripe", "accepted_attributed", now + 1);
    expect(recentPaymentDeliveries(f.db, f.site.id, "stripe", now)).toEqual([
      { outcome: "accepted_attributed", count: 3, lastAt: now + 1 }, { outcome: "rejected_signature", count: 1, lastAt: now - 2 * day },
    ]);
    expect(paymentConnection(f.db, f.site.id, "stripe")).toMatchObject({ lastReceivedAt: now + 1, lastOutcome: "accepted_attributed" });
    recordPaymentEvent(f.db, f.site.id, "stripe", "old", "old-payment", now - PAYMENT_EVENT_RETENTION_MS - 1);
    recordPaymentEvent(f.db, f.site.id, "stripe", "recent", "recent-payment", now - day);
    prunePayments(f.db, now + PAYMENT_DELIVERY_RETENTION_MS - 3 * day);
    expect(f.db.sqlite.query("SELECT event_id FROM payment_events").all()).toEqual([{ event_id: "recent" }]);
    expect(f.db.sqlite.query("SELECT count(*) n FROM payment_deliveries").get()).toEqual({ n: 3 });
  } finally { f.db.close(); }
});

test("disconnecting keeps what prevents double counting; deleting the site removes everything", () => {
  const f = fixture();
  try {
    f.connect();
    recordPaymentEvent(f.db, f.site.id, "stripe", "event-1", "payment-1", 1000);
    rememberPaymentAttribution(f.db, f.site.id, "stripe", ["sub"], { visitorIds: ["a"], at: 500 }, 1000);
    recordPaymentDelivery(f.db, f.site.id, "stripe", "accepted_unattributed", 1000);
    expect(deletePaymentConnection(f.db, f.site.id, "stripe")).toBe(true);
    expect(deletePaymentConnection(f.db, f.site.id, "stripe")).toBe(false);
    expect(paymentConnection(f.db, f.site.id, "stripe")).toBeNull();
    expect(f.db.sqlite.query("SELECT count(*) n FROM payment_deliveries").get()).toEqual({ n: 0 });
    expect(paymentKeySeen(f.db, f.site.id, "stripe", "payment-1")).toBe(true);
    expect(paymentAttributionFor(f.db, f.site.id, "stripe", ["sub"])).not.toBeNull();
    f.connect();
    recordPaymentDelivery(f.db, f.site.id, "stripe", "duplicate", 2000);
    deleteSiteControl(f.db, f.site.id);
    for (const table of ["payment_connections", "payment_events", "payment_attributions", "payment_deliveries"])
      expect(f.db.sqlite.query(`SELECT count(*) n FROM ${table}`).get()).toEqual({ n: 0 });
  } finally { f.db.close(); }
});
