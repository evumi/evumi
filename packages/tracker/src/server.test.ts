import { expect, test } from "bun:test";
import { createServerTracker } from "./server";

test("server tracker sends Plausible-compatible pageview and custom events with subpath apiHost and endpoint override", async () => {
  const seen: { url: string; headers: Record<string, string>; body: any }[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: JSON.parse(String(init?.body)),
    });
    return new Response(null, { status: 202 });
  }) as unknown as typeof fetch;

  const subpath = createServerTracker({
    domain: "example.com",
    apiHost: "https://myapp.com/_stats/",
    fetch: fakeFetch,
  });
  const pv = await subpath.pageview({
    url: "/pricing?utm_source=newsletter#top",
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    referrer: "https://news.ycombinator.com/",
  });
  expect(pv).toEqual({ status: "sent", httpStatus: 202 });
  expect(seen[0]!.url).toBe("https://myapp.com/_stats/api/event");
  expect(seen[0]!.headers["user-agent"]).toBe("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
  expect(seen[0]!.headers["x-forwarded-for"]).toBeUndefined();
  expect(seen[0]!.body).toEqual({
    n: "pageview",
    u: "https://example.com/pricing?utm_source=newsletter",
    d: "example.com",
    r: "https://news.ycombinator.com/",
  });

  const custom = createServerTracker({
    domain: "example.com",
    apiHost: "https://myapp.com",
    endpoint: "https://myapp.com/_collect",
    fetch: fakeFetch,
  });
  const ev = await custom.track("Purchase", {
    url: "https://example.com/checkout",
    userAgent: "CustomClient/1.0",
    ip: "203.0.113.42",
    props: { plan: "pro", seats: 5 },
    revenue: { amount: 49.99, currency: "USD" },
    interactive: false,
  });
  expect(ev).toEqual({ status: "sent", httpStatus: 202 });
  expect(seen[1]!.url).toBe("https://myapp.com/_collect");
  expect(seen[1]!.headers["x-forwarded-for"]).toBe("203.0.113.42");
  expect(seen[1]!.body).toEqual({
    n: "Purchase",
    u: "https://example.com/checkout",
    d: "example.com",
    p: { plan: "pro", seats: 5 },
    $: { amount: 49.99, currency: "USD" },
    i: false,
  });
});

test("server tracker returns structured errors on HTTP failures, timeouts, and invalid event inputs", async () => {
  const failing = createServerTracker({
    domain: "example.com",
    apiHost: "https://stats.example.com",
    fetch: (async () => new Response("rate limited", { status: 429 })) as unknown as typeof fetch,
  });
  const httpErr = await failing.pageview({ url: "https://example.com/", userAgent: "UA/1.0" });
  expect(httpErr.status).toBe("error");
  expect(httpErr.httpStatus).toBe(429);
  expect(httpErr.error?.message).toContain("429");

  const slow = createServerTracker({
    domain: "example.com",
    apiHost: "https://stats.example.com",
    timeoutMs: 25,
    fetch: ((_url: any, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as unknown as typeof fetch,
  });
  const timedOut = await slow.pageview({ url: "https://example.com/", userAgent: "UA/1.0" });
  expect(timedOut.status).toBe("error");
  expect(timedOut.error?.message).toContain("timed out");

  // Reject CRLF header injection and bad schemes safely.
  const badIp = await failing.track("Ping", {
    url: "https://example.com/",
    userAgent: "UA/1.0",
    ip: "1.1.1.1\r\nX-Injected: 1",
  });
  expect(badIp.status).toBe("error");

  const badUrl = await failing.track("Ping", {
    url: "javascript:alert(1)",
    userAgent: "UA/1.0",
  });
  expect(badUrl.status).toBe("error");

  expect(() => createServerTracker({ domain: "bad domain", apiHost: "https://stats.example.com" })).toThrow();
  expect(() => createServerTracker({ domain: "user@example.com", apiHost: "https://stats.example.com" })).toThrow();
  expect(() => createServerTracker({ domain: "example.com?foo=1", apiHost: "https://stats.example.com" })).toThrow();
  expect(() => createServerTracker({ domain: "example.com#hash", apiHost: "https://stats.example.com" })).toThrow();
  expect(() => createServerTracker({ domain: "example.com", apiHost: "https://u:p@stats.example.com" })).toThrow();
  expect(() => createServerTracker({ domain: "example.com", apiHost: "https://stats.example.com", endpoint: "https://stats.example.com/e?x=1" })).toThrow();
  expect(() => createServerTracker({ domain: "example.com", apiHost: "https://stats.example.com", timeoutMs: 0 })).toThrow();
});

test("server tracker cancels response bodies on both success and error responses", async () => {
  let cancels = 0;
  const makeResponse = (status: number) => ({
    ok: status >= 200 && status < 300,
    status,
    body: {
      cancel: async () => {
        cancels++;
      },
    },
  });
  let call = 0;
  const tracker = createServerTracker({
    domain: "example.com",
    apiHost: "https://stats.example.com",
    fetch: (async () => makeResponse(call++ === 0 ? 202 : 500)) as unknown as typeof fetch,
  });
  expect((await tracker.pageview({ url: "/", userAgent: "UA/1.0" })).status).toBe("sent");
  expect((await tracker.pageview({ url: "/", userAgent: "UA/1.0" })).status).toBe("error");
  expect(cancels).toBe(2);
});
