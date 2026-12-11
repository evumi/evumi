import { afterEach, expect, test } from "bun:test";
import { createTracker, withPaymentAttribution } from "./index";
import { requestPaymentAttribution } from "./payments";
import { createServerTracker } from "./server";

type Seen = { url: string; headers: Record<string, string>; body: any; credentials?: string };
/** A fetch that records the request and answers like the Evumi token endpoint. */
function tokenEndpoint(answer: () => Response | Promise<Response> = () => Response.json({ token: "ev1_abc-DEF_123", expiresAt: 1_800_000_000_000 })) {
  const seen: Seen[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: JSON.parse(String(init?.body)), credentials: init?.credentials });
    return answer();
  }) as unknown as typeof globalThis.fetch;
  return { seen, fetch };
}
const expected = { token: "ev1_abc-DEF_123", expiresAt: 1_800_000_000_000, clientReferenceId: "ev1_abc-DEF_123", metadata: { evumi_attribution: "ev1_abc-DEF_123" } };

const globals = globalThis as Record<string, unknown>;
const saved = { window: globals.window, location: globals.location, fetch: globals.fetch };
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) if (value === undefined) delete globals[name]; else globals[name] = value;
});

test("the request is a simple, credential-free POST and every failure resolves null", async () => {
  const ok = tokenEndpoint();
  expect(await requestPaymentAttribution({ endpoint: "https://stats.example.com/api/payments/attribution", domain: "example.com", url: "https://example.com/pricing", fetch: ok.fetch })).toEqual(expected);
  expect(ok.seen[0]).toEqual({ url: "https://stats.example.com/api/payments/attribution", headers: { "content-type": "text/plain" }, body: { d: "example.com", u: "https://example.com/pricing" }, credentials: "omit" });
  const failures: (() => Response | Promise<Response>)[] = [
    () => Response.json({ error: "Payments are not connected for this site" }, { status: 404 }),
    () => new Response(null, { status: 503 }),
    () => new Response("not json"),
    () => Response.json({ token: 42, expiresAt: 1 }),
    () => Response.json({ token: "has spaces", expiresAt: 1 }),
    () => { throw new Error("offline"); },
  ];
  for (const answer of failures) expect(await requestPaymentAttribution({ endpoint: "https://stats.example.com/api/payments/attribution", domain: "example.com", fetch: tokenEndpoint(answer).fetch })).toBeNull();
  // Checkout never waits long for analytics.
  const slow = (async (_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted"))))) as unknown as typeof fetch;
  const started = Date.now();
  expect(await requestPaymentAttribution({ endpoint: "https://stats.example.com/api/payments/attribution", domain: "example.com", fetch: slow, timeoutMs: 30 })).toBeNull();
  expect(Date.now() - started).toBeLessThan(2000);
});

test("a Payment Link gets the token as client_reference_id and still works without one", () => {
  expect(withPaymentAttribution("https://buy.stripe.com/test_123?prefilled_email=a%40b.test", expected)).toBe("https://buy.stripe.com/test_123?prefilled_email=a%40b.test&client_reference_id=ev1_abc-DEF_123");
  expect(withPaymentAttribution("https://buy.stripe.com/test_123", null)).toBe("https://buy.stripe.com/test_123");
});

test("browser tracker: one call, next to the event endpoint, skipped during SSR", async () => {
  delete globals.window;
  const ssr = createTracker({ domain: "example.com", apiHost: "https://stats.example.com" });
  expect(await ssr.paymentAttribution()).toBeNull();

  const endpoint = tokenEndpoint();
  globals.window = {};
  globals.location = { href: "https://example.com/pricing?plan=pro" };
  globals.fetch = endpoint.fetch;
  const tracker = createTracker({ domain: "example.com", apiHost: "https://myapp.com/_stats/" });
  expect(await tracker.paymentAttribution()).toEqual(expected);
  expect(endpoint.seen[0]).toMatchObject({ url: "https://myapp.com/_stats/api/payments/attribution", body: { d: "example.com", u: "https://example.com/pricing?plan=pro" } });
  // Cookieless sites send no browser ID.
  expect(endpoint.seen[0]!.body.evumi_id).toBeUndefined();
  globals.fetch = (async () => { throw new Error("blocked"); }) as unknown as typeof fetch;
  expect(await tracker.paymentAttribution()).toBeNull();
});

test("Server SDK: forwards the visitor's User-Agent and address, as it does for events", async () => {
  const endpoint = tokenEndpoint();
  const server = createServerTracker({ domain: "example.com", apiHost: "https://stats.example.com", fetch: endpoint.fetch });
  expect(await server.paymentAttribution({ userAgent: "Mozilla/5.0 (X11; Linux x86_64)", ip: "203.0.113.9", url: "/pricing", browserId: "3f2b8c1e-9a4d-4c6b-8e21-5d7f0a9b1c23" })).toEqual(expected);
  expect(endpoint.seen[0]).toEqual({
    url: "https://stats.example.com/api/payments/attribution",
    headers: { "content-type": "text/plain", "user-agent": "Mozilla/5.0 (X11; Linux x86_64)", "x-forwarded-for": "203.0.113.9" },
    body: { d: "example.com", u: "https://example.com/pricing", evumi_id: "3f2b8c1e-9a4d-4c6b-8e21-5d7f0a9b1c23" },
    credentials: "omit",
  });
  expect(await server.paymentAttribution({ userAgent: "Mozilla/5.0" })).toEqual(expected);
  expect(endpoint.seen[1]).toMatchObject({ body: { d: "example.com", u: "https://example.com/" } });
  expect(endpoint.seen[1]!.headers["x-forwarded-for"]).toBeUndefined();
  // Bad input never throws into a checkout handler, and never reaches the network.
  for (const bad of [{ userAgent: "" }, { userAgent: "Mozilla\r\nX-Injected: 1" }, { userAgent: "Mozilla/5.0", ip: "1.1.1.1\nx" }, { userAgent: "Mozilla/5.0", url: "ftp://example.com/" }])
    expect(await server.paymentAttribution(bad)).toBeNull();
  expect(endpoint.seen).toHaveLength(2);
});
