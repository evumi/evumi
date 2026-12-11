import { expect, test } from "bun:test";
import { defaultPreferences, type BotReceipt, type Receipt, type SitePreferences } from "@evumi/shared";
import { createMobileTrackerRuntime, mobileUserAgent, type MobilePlatform, type MobileStorage } from "../../../../packages/tracker/src/mobile";
import { classifyAgent } from "./bot-rules";
import { browserDimensions } from "./browser";
import { dimensions } from "./identity";
import { createIngestService, type IngestDependencies } from "./ingest";
import type { AgentClassifier } from "./ua-classifier";
import { parseEvent } from "@evumi/plausible-compat";

const ios = mobileUserAgent({ os: "ios", osVersion: "17.4", deviceType: "mobile" }, "2.3.1");
const androidTablet = mobileUserAgent({ os: "android", osVersion: "14", deviceType: "tablet" }, "2.3.1-beta.2");

/** The real collector behind the SDK's fetch: no HTTP server, no Redis, no classifier process. */
function collector(preferences: Partial<SitePreferences> = {}) {
  const receipts: Receipt[] = [], diagnostics: BotReceipt[] = [], responses: Response[] = [];
  let sequence = 0;
  const classifier: AgentClassifier = {
    classify: async userAgent => ({ ...classifyAgent(userAgent), status: "classified" }),
    stats: () => ({ too_long: 0, timeout: 0, overloaded: 0, unavailable: 0, restarts: 0 }),
    close() {},
  };
  const receive = createIngestService({
    config: { authSecret: "test-secret-".repeat(4) } as IngestDependencies["config"],
    queue: { async enqueue(batch: Receipt[]) { receipts.push(...batch); } } as IngestDependencies["queue"],
    bots: { async enqueue(batch: BotReceipt[]) { diagnostics.push(...batch); return true; } } as IngestDependencies["bots"],
    getPeer: () => "203.0.113.9",
    classifier,
    source: {
      resolveDomain: domain => domain === "app.example.com" ? { id: "site-1", teamId: "team-1", domain } : null,
      preferences: () => ({ ...defaultPreferences(), ...preferences }),
      salts: () => ["salt-today", "salt-yesterday"],
      nextSequence: () => String(++sequence),
    },
  });
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    let response: Response;
    try {
      const result = await receive(new Request(String(input), { method: "POST", headers: init?.headers, body: init?.body }));
      response = new Response(null, { status: 202, headers: result.dropped ? { "x-plausible-dropped": "1" } : {} });
    } catch (error) { response = new Response(null, { status: (error as { status?: number }).status ?? 500 }); }
    responses.push(response);
    return response;
  }) as unknown as typeof globalThis.fetch;
  return { receipts, diagnostics, responses, fetch };
}
function phone(fetch: typeof globalThis.fetch, userAgent: string | undefined = ios) {
  let time = 0, active = true;
  const listeners = new Set<(active: boolean) => void>();
  const platform: MobilePlatform = {
    userAgent, fetch,
    now: () => Date.now(), monotonic: () => time, random: () => Math.random(),
    later: (callback, ms) => setTimeout(callback, ms), cancel: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
    isActive: () => active,
    onActiveChange: listener => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  return { platform, sleep(ms: number) { time += ms; }, setActive(next: boolean) { active = next; for (const listener of [...listeners]) listener(next); } };
}
const memory = (): MobileStorage => {
  const values = new Map<string, string>();
  return { getItem: async key => values.get(key) ?? null, setItem: async (key, value) => { values.set(key, value); }, removeItem: async key => { values.delete(key); } };
};
const settle = () => new Promise(resolve => setTimeout(resolve, 10));

test("the collector accepts what the mobile SDK sends and reports screens, engagement, revenue and the app client", async () => {
  const server = collector({ clientRevenue: true });
  const device = phone(server.fetch);
  const tracker = createMobileTrackerRuntime({ domain: "app.example.com", apiHost: "https://stats.example.com", routePatterns: ["/orders/:id"] }, device.platform);
  void tracker.trackScreen("/orders/981?utm_source=push&utm_campaign=spring&token=secret", { referrer: "https://news.example/story?id=1" });
  void tracker.track("Purchase", { props: { plan: "pro" }, revenue: { amount: "49.90", currency: "usd" } });
  await settle();
  device.sleep(4200);
  device.setActive(false);
  await settle();
  expect(server.responses.map(response => response.status)).toEqual([202, 202, 202]);
  expect(server.diagnostics).toEqual([]);
  expect(server.receipts).toHaveLength(3);
  const [screen, purchase, engagement] = server.receipts as [Receipt, Receipt, Receipt];
  expect(screen).toMatchObject({
    name: "pageview", hostname: "app.example.com", pathname: "/orders/:id",
    utmSource: "push", utmCampaign: "spring", source: "push", referrer: "https://news.example/story",
    browser: "Mobile App", browserVersion: "2.3.1", os: "iOS", osVersion: "17.4", device: "Mobile",
    siteId: "site-1", teamId: "team-1",
  });
  expect(purchase).toMatchObject({ name: "Purchase", pathname: "/orders/:id", props: { plan: "pro" }, revenue: { amount: "49.90", currency: "USD" }, browser: "Mobile App" });
  expect(engagement).toMatchObject({ name: "engagement", pathname: "/orders/:id", engagementTime: 4200, scrollDepth: null });
  // One anonymous visitor for the three events, and a distinct receipt each.
  expect(new Set(server.receipts.map(receipt => receipt.visitorId)).size).toBe(1);
  expect(new Set(server.receipts.map(receipt => receipt.id)).size).toBe(3);
  expect(JSON.stringify(server.receipts)).not.toContain("secret");
});

test("the install identity is used only when the site enables it, and survives a changed network address", async () => {
  for (const [visitorIdentity, stable] of [["cookieless", false], ["browser", true]] as const) {
    const server = collector({ visitorIdentity });
    const storage = memory();
    let address = "203.0.113.9";
    const fetch = ((input: RequestInfo | URL, init?: RequestInit) => server.fetch(input, { ...init, headers: { ...(init?.headers as Record<string, string>), "x-forwarded-for": address } })) as typeof globalThis.fetch;
    const tracker = createMobileTrackerRuntime({ domain: "app.example.com", apiHost: "https://stats.example.com", identity: "install", storage }, phone(fetch).platform);
    void tracker.trackScreen("Home");
    await settle();
    // Wi-Fi to mobile data.
    address = "198.51.100.77";
    void tracker.trackScreen("Settings");
    await settle();
    expect(server.receipts).toHaveLength(2);
    expect(server.receipts[0]!.visitorId === server.receipts[1]!.visitorId).toBe(stable);
    // The raw install ID never enters the queue.
    expect(JSON.stringify(server.receipts)).not.toMatch(/evumi_id|browserId/);
  }
});

test("a retried delivery keeps its receipt, so the collector counts the event once", async () => {
  const server = collector();
  let attempts = 0;
  // The first response is lost after the collector has queued the event.
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await server.fetch(input, init);
    if (++attempts === 1) throw new Error("connection reset");
    return response;
  }) as typeof globalThis.fetch;
  let time = 0;
  const timers: { at: number; run: () => void }[] = [];
  const device = phone(fetch);
  const tracker = createMobileTrackerRuntime({ domain: "app.example.com", apiHost: "https://stats.example.com" }, {
    ...device.platform, monotonic: () => time,
    later: (run, ms) => { const timer = { at: time + ms, run }; timers.push(timer); return timer; },
    cancel: timer => { const index = timers.indexOf(timer as (typeof timers)[number]); if (index >= 0) timers.splice(index, 1); },
  });
  const sent = tracker.trackScreen("Home");
  await settle();
  for (let i = 0; i < 6 && attempts < 2; i++) {
    const next = timers.sort((a, b) => a.at - b.at).shift();
    if (!next) break;
    time = next.at;
    next.run();
    await settle();
  }
  expect(await sent).toEqual({ status: "sent", httpStatus: 202 });
  expect(attempts).toBe(2);
  expect(server.receipts).toHaveLength(2);
  // Same stable ID on both deliveries: the analytics writer stores one of them.
  expect(server.receipts[0]!.id).toBe(server.receipts[1]!.id);
  expect(server.receipts[0]!.id).toMatch(/^[0-9a-f]{64}$/);
});

test("the native app User-Agent is classified as Mobile App with the app's version, OS and device class", () => {
  const event = parseEvent({ n: "pageview", d: "app.example.com", u: "app://app.example.com/Home" });
  expect(event).toMatchObject({ hostname: "app.example.com", pathname: "/Home", domains: ["app.example.com"] });
  expect(dimensions(event, ios)).toMatchObject({ browser: "Mobile App", browserVersion: "2.3.1", os: "iOS", osVersion: "17.4", device: "Mobile" });
  expect(dimensions(event, androidTablet)).toMatchObject({ browser: "Mobile App", browserVersion: "2.3.1-beta.2", os: "Android", osVersion: "14", device: "Tablet" });
  expect(dimensions(event, mobileUserAgent({ os: "ios", deviceType: "tablet" }))).toMatchObject({ browser: "Mobile App", browserVersion: "", os: "iOS", osVersion: "", device: "Tablet" });
  expect(dimensions(event, mobileUserAgent({ os: "android" }))).toMatchObject({ browser: "Mobile App", browserVersion: "", os: "Android", device: "Mobile" });
  for (const userAgent of [ios, androidTablet, mobileUserAgent({ os: "android", osVersion: "15" }), mobileUserAgent({ os: "ios", osVersion: "18.1" }, "10.0.0+4567")])
    expect(classifyAgent(userAgent)).toEqual({ bot: false, detector: null, label: null });
});

test("the app token counts only as the first product: an in-app browser or a browser that appends it keeps its own name", () => {
  const webview = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 ";
  expect(browserDimensions(webview + "MicroMessenger/8.0.50 EvumiApp/9.9")).toEqual({ browser: "WeChat", browserVersion: "8.0.50" });
  const chrome = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 EvumiApp/9.9";
  expect(browserDimensions(chrome)).toEqual({ browser: "Chrome", browserVersion: "130.0.0.0" });
  // Not the documented shape: no guess.
  for (const userAgent of ["EvumiApplication/1.0 (iPhone; iOS 17.4; Mobile)", "EvumiApp/1.0/2 (iPhone; iOS 17.4; Mobile)", "EvumiApp/" + "1".repeat(33) + " (Android 14; Mobile)", "MyEvumiApp/1.0"])
    expect(browserDimensions(userAgent).browser).toBe("");
  expect(browserDimensions("EvumiApp/2.3.1")).toEqual({ browser: "Mobile App", browserVersion: "2.3.1" });
});

test("stock native HTTP clients are counted and no longer listed as an isbot-only disagreement; real bots still are", async () => {
  for (const userAgent of ["okhttp/4.12.0", "okhttp/5.0.0-alpha.14", "MyApp/42 CFNetwork/1474 Darwin/23.0.0", "Dalvik/2.1.0 (Linux; U; Android 14; Pixel 8 Build/UQ1A.240205.002)"])
    expect(classifyAgent(userAgent)).toEqual({ bot: false, detector: null, label: null });
  // Only the bare client identifier is exempt.
  expect(classifyAgent("okhttp/4.12.0 Googlebot/2.1").bot).toBe(true);
  expect(classifyAgent("python-requests/2.31").detector).toBe("isbot");
  const server = collector();
  const tracker = createMobileTrackerRuntime({ domain: "app.example.com", apiHost: "https://stats.example.com" }, phone(server.fetch, "okhttp/4.12.0").platform);
  expect((await Promise.all([tracker.trackScreen("Home"), settle()]))[0]).toEqual({ status: "sent", httpStatus: 202 });
  expect(server.receipts).toHaveLength(1);
  expect(server.diagnostics).toEqual([]);
  const crawler = createMobileTrackerRuntime({ domain: "app.example.com", apiHost: "https://stats.example.com" }, phone(server.fetch, "Googlebot/2.1").platform);
  void crawler.trackScreen("Home");
  await settle();
  expect(server.receipts).toHaveLength(1);
  expect(server.diagnostics).toMatchObject([{ bot: "Googlebot", detector: "both" }]);
});

test("a site that restricts hosts accepts the app when its report host is allowed", async () => {
  const restricted = { allowAllDomains: false, allowedDomains: ["app.example.com"] };
  const server = collector(restricted);
  const allowed = createMobileTrackerRuntime({ domain: "app.example.com", apiHost: "https://stats.example.com" }, phone(server.fetch).platform);
  const other = createMobileTrackerRuntime({ domain: "app.example.com", apiHost: "https://stats.example.com", hostname: "ios.example.org" }, phone(server.fetch).platform);
  void allowed.trackScreen("Home");
  void other.trackScreen("Home");
  await settle();
  expect(server.receipts.map(receipt => receipt.hostname)).toEqual(["app.example.com"]);
  // The rejected host is answered like any filtered event; order of the two responses is not fixed.
  expect(server.responses.map(response => response.headers.get("x-plausible-dropped") ?? "").sort()).toEqual(["", "1"]);
});
