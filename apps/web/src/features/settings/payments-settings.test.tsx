import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as m from "@evumi/i18n/messages";
import { PAYMENT_DELIVERY_OUTCOMES, STRIPE_WEBHOOK_EVENT_TYPES, type PaymentConnectionStatus, type PaymentSettings } from "@evumi/shared";
import { PaymentSettingsPanel, paymentAttributionSnippet, paymentOutcomeLabel } from "./payments-settings";

const url = "https://stats.example.com/api/payments/webhook/stripe/AbCdEfGhIjKlMnOpQrStUvWxYz012345";
const none: PaymentConnectionStatus = {
  provider: "stripe", connected: false, webhookUrl: null, secretHint: null, previousSecretUntil: null, acceptTestEvents: false,
  connectedAt: null, rotatedAt: null, lastReceivedAt: null, lastOutcome: null, recent: [],
};
const connected: PaymentConnectionStatus = {
  ...none, connected: true, webhookUrl: url, secretHint: "…9f2a", connectedAt: 1, lastReceivedAt: Date.UTC(2026, 11, 1, 9, 30), lastOutcome: "accepted_attributed",
  recent: [{ outcome: "accepted_attributed", count: 1204, lastAt: 2 }, { outcome: "rejected_signature", count: 3, lastAt: 1 }],
};
const settings = (connection: PaymentConnectionStatus, extra: Partial<PaymentSettings> = {}): PaymentSettings =>
  ({ canSave: true, canManage: true, visitorIdentity: "cookieless", clientRevenue: false, connections: [connection], ...extra });
function render(data: PaymentSettings) {
  const client = new QueryClient();
  client.setQueryData(["payments", "site-1"], data);
  return renderToStaticMarkup(<QueryClientProvider client={client}><PaymentSettingsPanel siteId="site-1" /></QueryClientProvider>);
}
// Messages render in the test runtime's locale; compare with the same message functions.
const escaped = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#x27;");

test("every delivery outcome has its own label", () => {
  const labels = PAYMENT_DELIVERY_OUTCOMES.map(paymentOutcomeLabel);
  expect(labels.every((label) => typeof label === "string" && label.length > 0)).toBe(true);
  expect(new Set(labels).size).toBe(PAYMENT_DELIVERY_OUTCOMES.length);
  expect(paymentAttributionSnippet("cookieless")).toContain("analytics.paymentAttribution()");
  expect(paymentAttributionSnippet("browser")).toContain("anonymous browser ID");
});

test("a manager is led from the webhook URL to the signing secret to the delivery status", () => {
  const start = render(settings(none));
  expect(start).toContain(escaped(m.payments_create_url()));
  expect(start).not.toContain('type="password"');
  expect(start).toContain('href="/docs/guides/payments"');

  const reserved = render(settings({ ...none, webhookUrl: url }));
  expect(reserved).toContain(url);
  expect(reserved).toContain('type="password"');
  expect(reserved).toContain(escaped(m.payments_connect()));
  for (const type of STRIPE_WEBHOOK_EVENT_TYPES) expect(reserved).toContain(type);
  // Nothing about deliveries or test mode before there is a secret.
  expect(reserved).not.toContain(escaped(m.payments_deliveries_title()));

  const live = render(settings(connected, { clientRevenue: true }));
  expect(live).toContain(escaped(m.payments_secret_stored({ hint: "…9f2a" })));
  expect(live).not.toContain('type="password"');
  expect(live).toContain(escaped(m.payments_rotate()));
  expect(live).toContain(escaped(paymentOutcomeLabel("rejected_signature")));
  expect(live).toContain((1204).toLocaleString());
  expect(live).toContain(escaped(m.payments_client_revenue_warning()));
  expect(live).toContain(escaped(m.payments_disconnect()));
  expect(render(settings(connected))).not.toContain(escaped(m.payments_client_revenue_warning()));
});

test("without the sealing key nothing can be created, and other members only see the state", () => {
  const noKey = render(settings(none, { canSave: false }));
  expect(noKey).toContain(escaped(m.payments_key_missing()));
  expect(noKey).toMatch(/<button[^>]*\sdisabled(=""|\s|>)/);
  const viewer = render(settings({ ...connected, webhookUrl: null, secretHint: null }, { canManage: false }));
  expect(viewer).toContain(escaped(m.payments_connected_readonly()));
  expect(viewer).not.toContain("/api/payments/webhook/");
  expect(viewer).not.toContain(escaped(m.payments_disconnect()));
  expect(render(settings(none, { canManage: false }))).toContain(escaped(m.payments_not_connected_readonly()));
});
