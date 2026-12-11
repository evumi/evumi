import { expect, test } from "bun:test";
import { androidRelease, createMobileTrackerRuntime, expoRouteTemplate, mobileUserAgent, type MobileStorage, type MobileTrackerOptions } from "./mobile";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const base = 1_800_000_000_000;
type Sent = { url: string; headers: Record<string, string>; body: any };
type Reply = number | Error | { status: number; retryAfter?: string };

/** A phone with a controllable clock, network, storage and foreground state. */
function device(init: { stored?: Map<string, string>; active?: boolean; failStorage?: boolean } = {}) {
  let time = 0, count = 0, active = init.active !== false;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const stored = init.stored ?? new Map<string, string>();
  const requests: Sent[] = [], replies: Reply[] = [], listeners = new Set<(active: boolean) => void>();
  const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 0)); for (let i = 0; i < 12; i++) await Promise.resolve(); };
  const storage: MobileStorage = {
    getItem: async key => { if (init.failStorage) throw new Error("denied"); return stored.get(key) ?? null; },
    setItem: async (key, value) => { if (init.failStorage) throw new Error("denied"); stored.set(key, value); },
    removeItem: async key => { if (init.failStorage) throw new Error("denied"); stored.delete(key); },
  };
  const fetch = (async (input: RequestInfo | URL, request?: RequestInit) => {
    requests.push({ url: String(input), headers: Object.fromEntries(new Headers(request?.headers).entries()), body: JSON.parse(String(request?.body)) });
    const reply = replies.length ? replies.shift()! : 202;
    if (reply instanceof Error) throw reply;
    const status = typeof reply === "number" ? reply : reply.status;
    return new Response(null, { status, headers: typeof reply === "object" && reply.retryAfter ? { "Retry-After": reply.retryAfter } : {} });
  }) as unknown as typeof globalThis.fetch;
  return {
    stored, storage, requests, replies, settle,
    get time() { return time; },
    platform: {
      userAgent: "EvumiApp/2.3.1 (iPhone; iOS 17.4; Mobile)", fetch,
      now: () => base + time, monotonic: () => time, random: () => 0.5,
      later: (fn: () => void, ms: number) => { const id = ++count; timers.set(id, { at: time + ms, fn }); return id; },
      cancel: (id: unknown) => { timers.delete(id as number); },
      isActive: () => active,
      onActiveChange: (listener: (active: boolean) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    },
    listeners,
    /** Move both clocks without running timers, as a suspended app experiences it. */
    sleep(ms: number) { time += ms; },
    async advance(ms: number) {
      await settle();
      const end = time + ms;
      for (let i = 0; i < 500; i++) {
        const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]);
        time = Math.max(time, next[1].at);
        next[1].fn();
        await settle();
      }
      time = end;
      await settle();
    },
    async setActive(next: boolean) { active = next; for (const listener of [...listeners]) listener(next); await settle(); },
  };
}
const options = (extra: Partial<MobileTrackerOptions> = {}): MobileTrackerOptions => ({ domain: "app.example.com", apiHost: "https://stats.example.com", ...extra });
const queueKey = (endpoint = "https://stats.example.com/api/event", domain = "app.example.com") => `evumi:mobile:queue:v1:${JSON.stringify([endpoint, domain])}`;
const installKey = "evumi:mobile:install:v1:app.example.com";

test("a screen is a pageview on app://<site domain>/<screen>, with the app's User-Agent and a retry receipt", async () => {
  const phone = device();
  const tracker = createMobileTrackerRuntime(options(), phone.platform);
  const sent = tracker.trackScreen("Order history", { props: { plan: "pro" }, referrer: "android-app://com.google.android.gm/" });
  await phone.settle();
  expect(await sent).toEqual({ status: "sent", httpStatus: 202 });
  expect(phone.requests).toHaveLength(1);
  const [request] = phone.requests;
  expect(request!.url).toBe("https://stats.example.com/api/event");
  expect(request!.headers).toMatchObject({ "content-type": "application/json", "user-agent": "EvumiApp/2.3.1 (iPhone; iOS 17.4; Mobile)" });
  expect(request!.body).toEqual({
    n: "pageview", u: "app://app.example.com/Order%20history", d: "app.example.com",
    r: "android-app://com.google.android.gm/", p: { plan: "pro" },
    evumi_event_id: expect.stringMatching(UUID), evumi_qt: 0,
  });
});

test("the collector address accepts a subpath prefix or an explicit endpoint, and the report host can be overridden", async () => {
  const phone = device();
  const prefixed = createMobileTrackerRuntime(options({ apiHost: "https://api.myapp.com/_stats/", hostname: "iOS.Example.com", domain: "localhost:3000" }), phone.platform);
  void prefixed.trackScreen("/");
  await phone.settle();
  expect(phone.requests[0]!.url).toBe("https://api.myapp.com/_stats/api/event");
  expect(phone.requests[0]!.body).toMatchObject({ u: "app://ios.example.com/", d: "localhost:3000" });
  const custom = createMobileTrackerRuntime(options({ endpoint: "https://api.myapp.com/_collect" }), phone.platform);
  void custom.trackScreen("Home");
  await phone.settle();
  expect(phone.requests[1]!.url).toBe("https://api.myapp.com/_collect");
  // The site domain's port is not part of a host name.
  const local = createMobileTrackerRuntime(options({ domain: "localhost:3000" }), phone.platform);
  void local.trackScreen("Home");
  await phone.settle();
  expect(phone.requests[2]!.body.u).toBe("app://localhost/Home");
});

test("invalid configuration is rejected when the tracker is created", () => {
  const phone = device();
  for (const bad of [
    { domain: "" }, { domain: "a.com,b.com" }, { domain: "https://a.com" },
    { apiHost: "stats.example.com" }, { apiHost: "ftp://stats.example.com" }, { apiHost: "https://user:pw@stats.example.com" }, { apiHost: "https://stats.example.com/?x=1" },
    { endpoint: "https://stats.example.com/e#x" }, { hostname: "app.example.com/path" }, { hostname: "app://x" },
    { identity: "browser" as never }, { userAgent: "MyApp/1.0 应用" }, { userAgent: "Evil\r\nX-Injected: 1" },
  ] satisfies Partial<MobileTrackerOptions>[])
    expect(() => createMobileTrackerRuntime(options(bad), phone.platform)).toThrow();
});

test("concrete paths are grouped by route patterns or an explicit template, and only campaign parameters leave the app", async () => {
  const phone = device();
  const tracker = createMobileTrackerRuntime(options({ routePatterns: ["/users/:id", "/users/new", "/files/:path*"] }), phone.platform);
  void tracker.trackScreen("/users/123?utm_source=push&utm_campaign=spring%20sale&token=secret#section");
  void tracker.trackScreen("/users/new");
  // Router search params mix route parameters, repeated values and campaign fields; only the last kind is kept.
  void tracker.trackScreen("/files/a/b/c", { searchParams: { ref: "share", session: "private", id: "981", path: ["a", "b", "c"], missing: undefined } });
  // Expo Router and Next.js bracket syntax, route groups and optional parameters are normalized.
  void tracker.trackScreen("/shop/42/reviews", { routeTemplate: "/(tabs)/shop/[id]/reviews" });
  void tracker.trackScreen("/docs/a/b", { routeTemplate: "/docs/[...slug]" });
  void tracker.trackScreen("/unmatched/7");
  await phone.settle();
  expect(phone.requests.map(request => request.body.u)).toEqual([
    "app://app.example.com/users/:id?utm_source=push&utm_campaign=spring%20sale",
    "app://app.example.com/users/new",
    "app://app.example.com/files/:path?ref=share",
    "app://app.example.com/shop/:id/reviews",
    "app://app.example.com/docs/:slug",
    "app://app.example.com/unmatched/7",
  ]);
  const kept = createMobileTrackerRuntime(options({ includeSearchParams: ["tab"] }), phone.platform);
  void kept.trackScreen("/settings?tab=billing&utm_source=x");
  await phone.settle();
  expect(phone.requests.at(-1)!.body.u).toBe("app://app.example.com/settings?tab=billing");
});

test("an unsupported template or an empty screen is returned as an error, never thrown", async () => {
  const phone = device(), errors: string[] = [];
  const tracker = createMobileTrackerRuntime(options({ onError: error => errors.push(error.message) }), phone.platform);
  for (const result of [
    await tracker.trackScreen("/a", { routeTemplate: "/a/{weird}" }),
    await tracker.trackScreen("  "),
    await tracker.trackScreen("//other.example/x"),
    await tracker.track("pageview"),
    await tracker.track("engagement"),
    await tracker.track(""),
  ]) expect(result.status).toBe("error");
  expect(errors).toHaveLength(6);
  expect(phone.requests).toHaveLength(0);
});

test("the current screen is not counted twice, a new instance of it is, and a failed screen can be reported again", async () => {
  const phone = device();
  const tracker = createMobileTrackerRuntime(options(), phone.platform);
  void tracker.trackScreen("Profile", { key: "Profile-a" });
  expect(await tracker.trackScreen("Profile", { key: "Profile-a" })).toEqual({ status: "skipped" });
  void tracker.trackScreen("Profile", { key: "Profile-b" });
  await phone.settle();
  expect(phone.requests.filter(request => request.body.n === "pageview")).toHaveLength(2);
  phone.replies.push(400);
  const rejected = tracker.trackScreen("Settings");
  await phone.settle();
  expect((await rejected).status).toBe("error");
  void tracker.trackScreen("Settings");
  await phone.settle();
  expect(phone.requests.filter(request => request.body.u.endsWith("/Settings"))).toHaveLength(2);
});

test("custom events carry the current screen, properties, revenue and the non-interactive flag", async () => {
  const phone = device();
  const tracker = createMobileTrackerRuntime(options(), phone.platform);
  void tracker.track("App opened", { interactive: false });
  void tracker.trackScreen("/checkout");
  void tracker.track("Purchase", { props: { plan: "pro", seats: 5 }, revenue: { amount: "49.90", currency: "USD" } });
  await phone.settle();
  expect(phone.requests.map(request => request.body)).toMatchObject([
    { n: "App opened", u: "app://app.example.com/", d: "app.example.com", i: false },
    { n: "pageview", u: "app://app.example.com/checkout" },
    { n: "Purchase", u: "app://app.example.com/checkout", p: { plan: "pro", seats: 5 }, $: { amount: "49.90", currency: "USD" } },
  ]);
  expect(phone.requests[0]!.body.p).toBeUndefined();
});

test("time on a screen is reported as engagement when the app leaves the foreground or the screen changes", async () => {
  const phone = device();
  const tracker = createMobileTrackerRuntime(options(), phone.platform);
  void tracker.trackScreen("Home", { props: { tab: "feed" } });
  await phone.settle();
  phone.sleep(1200);
  await phone.setActive(false);
  // A screen's first engagement is always sent, as the web tracker does.
  expect(phone.requests.at(-1)!.body).toMatchObject({ n: "engagement", u: "app://app.example.com/Home", d: "app.example.com", e: 1200, p: { tab: "feed" } });
  expect(phone.requests.at(-1)!.body.sd).toBeUndefined();
  // Time in the background is not engagement.
  phone.sleep(60_000);
  await phone.setActive(true);
  phone.sleep(2000);
  await phone.setActive(false);
  expect(phone.requests).toHaveLength(2);
  await phone.setActive(true);
  phone.sleep(1500);
  await phone.setActive(false);
  // 2000 + 1500 ms accumulated across the short foreground periods.
  expect(phone.requests.at(-1)!.body).toMatchObject({ n: "engagement", e: 3500 });
  await phone.setActive(true);
  phone.sleep(800);
  void tracker.trackScreen("Detail");
  await phone.settle();
  // Below three seconds since the last report: held back, and the new screen starts from zero.
  expect(phone.requests.map(request => request.body.n)).toEqual(["pageview", "engagement", "engagement", "pageview"]);
  phone.sleep(400);
  void tracker.trackScreen("Home");
  await phone.settle();
  expect(phone.requests.at(-2)!.body).toMatchObject({ n: "engagement", u: "app://app.example.com/Detail", e: 400 });
  expect(phone.requests.at(-1)!.body).toMatchObject({ n: "pageview", u: "app://app.example.com/Home" });
});

test("returning after the visit has timed out reports the current screen again; a short absence does not", async () => {
  const phone = device();
  const tracker = createMobileTrackerRuntime(options(), phone.platform);
  const pageviews = () => phone.requests.filter(request => request.body.n === "pageview");
  void tracker.trackScreen("Home");
  await phone.settle();
  await phone.setActive(false);
  phone.sleep(29 * 60_000);
  await phone.setActive(true);
  await phone.advance(5000);
  expect(pageviews()).toHaveLength(1);
  await phone.setActive(false);
  phone.sleep(31 * 60_000);
  await phone.setActive(true);
  // The app gets a moment to navigate before the current screen starts the new visit.
  expect(pageviews()).toHaveLength(1);
  await phone.advance(1500);
  expect(pageviews()).toHaveLength(2);
  expect(pageviews()[1]!.body.u).toBe("app://app.example.com/Home");
  expect(pageviews()[1]!.body.evumi_event_id).not.toBe(pageviews()[0]!.body.evumi_event_id);
  // Engagement restarts with the new visit.
  phone.sleep(700);
  await phone.setActive(false);
  expect(phone.requests.at(-1)!.body).toMatchObject({ n: "engagement", e: 700 });
});

test("a deep link that brings the app back after a long absence is the entry of the new visit", async () => {
  const phone = device();
  const tracker = createMobileTrackerRuntime(options(), phone.platform);
  const names = () => phone.requests.map(request => [request.body.n, request.body.u]);
  void tracker.trackScreen("Home");
  await phone.settle();
  await phone.setActive(false);
  phone.sleep(45 * 60_000);
  await phone.setActive(true);
  await phone.advance(300);
  void tracker.trackScreen("/offers/7?utm_source=push", { routeTemplate: "/offers/:id", referrer: "https://news.example/" });
  await phone.advance(5000);
  // No pageview or engagement for the stale Home screen ahead of the campaign entry.
  expect(names().slice(1)).toEqual([["pageview", "app://app.example.com/offers/:id?utm_source=push"]]);
  expect(phone.requests.at(-1)!.body.r).toBe("https://news.example/");

  // The same screen reopened by a link after another long absence counts again, with its campaign.
  await phone.setActive(false);
  phone.sleep(45 * 60_000);
  await phone.setActive(true);
  void tracker.trackScreen("/offers/7?utm_source=email", { routeTemplate: "/offers/:id" });
  await phone.advance(5000);
  expect(names().at(-1)).toEqual(["pageview", "app://app.example.com/offers/:id?utm_source=email"]);
  expect(phone.requests.filter(request => request.body.n === "pageview")).toHaveLength(3);

  // Backgrounded again before the moment has passed: the return is still pending on the next activation,
  // and stale campaign attribution from the earlier deep link is stripped on the organic return.
  await phone.setActive(false);
  phone.sleep(45 * 60_000);
  await phone.setActive(true);
  await phone.advance(200);
  await phone.setActive(false);
  phone.sleep(10_000);
  await phone.setActive(true);
  await phone.advance(1500);
  expect(names().at(-1)).toEqual(["pageview", "app://app.example.com/offers/:id"]);
  expect(phone.requests.filter(request => request.body.n === "pageview")).toHaveLength(4);
});

test("returning after a session timeout strips campaign params immediately, including during the 1.5s RETURN_DELAY window", async () => {
  const phone = device();
  const tracker = createMobileTrackerRuntime(options({ includeSearchParams: ["tab", "utm_source", "utm_campaign", "ref", "source"] }), phone.platform);
  void tracker.trackScreen("/settings?tab=billing&utm_source=email&utm_campaign=launch&ref=share&source=newsletter");
  await phone.settle();
  expect(phone.requests[0]!.body.u).toBe("app://app.example.com/settings?tab=billing&utm_source=email&utm_campaign=launch&ref=share&source=newsletter");
  await phone.setActive(false);
  phone.sleep(31 * 60_000);
  await phone.setActive(true);
  // Custom event fired inside the 1.5s RETURN_DELAY window must NOT inherit stale campaign params!
  await phone.advance(200);
  void tracker.track("Button Click");
  await phone.settle();
  expect(phone.requests.at(-1)!.body).toMatchObject({ n: "Button Click", u: "app://app.example.com/settings?tab=billing" });
  // Organic return pageview after RETURN_DELAY also keeps only non-campaign params.
  await phone.advance(1300);
  expect(phone.requests.filter(r => r.body.n === "pageview").at(-1)!.body.u).toBe("app://app.example.com/settings?tab=billing");
});

test("an app started in the background does not count engagement until it is shown", async () => {
  const phone = device({ active: false });
  const tracker = createMobileTrackerRuntime(options(), phone.platform);
  void tracker.trackScreen("Home");
  await phone.settle();
  phone.sleep(10_000);
  await phone.setActive(true);
  phone.sleep(500);
  await phone.setActive(false);
  expect(phone.requests.at(-1)!.body).toMatchObject({ n: "engagement", e: 500 });
});

test("cookieless is the default; the install identity needs storage, persists across launches and replaces invalid values", async () => {
  const stored = new Map<string, string>();
  const first = device({ stored });
  void createMobileTrackerRuntime(options({ storage: first.storage }), first.platform).trackScreen("Home");
  await first.settle();
  expect(first.requests[0]!.body.evumi_id).toBeUndefined();
  expect(stored.has(installKey)).toBe(false);

  const noStorage = device();
  void createMobileTrackerRuntime(options({ identity: "install" }), noStorage.platform).trackScreen("Home");
  await noStorage.settle();
  expect(noStorage.requests[0]!.body.evumi_id).toBeUndefined();

  const tracker = createMobileTrackerRuntime(options({ identity: "install", storage: first.storage }), first.platform);
  void tracker.trackScreen("Home");
  void tracker.track("Signup");
  await first.settle();
  const id = stored.get(installKey)!;
  expect(id).toMatch(UUID);
  expect(first.requests.slice(1).map(request => request.body.evumi_id)).toEqual([id, id]);
  first.sleep(1000);
  await first.setActive(false);
  expect(first.requests.at(-1)!.body).toMatchObject({ n: "engagement", evumi_id: id });

  const relaunch = device({ stored });
  void createMobileTrackerRuntime(options({ identity: "install", storage: relaunch.storage }), relaunch.platform).trackScreen("Home");
  await relaunch.settle();
  expect(relaunch.requests[0]!.body.evumi_id).toBe(id);

  stored.set(installKey, "not-a-uuid");
  const repaired = device({ stored });
  void createMobileTrackerRuntime(options({ identity: "install", storage: repaired.storage, randomUUID: () => "0B1F0C2E-6A4B-4C8E-9D2F-3A5B7C9D1E2F" }), repaired.platform).trackScreen("Home");
  await repaired.settle();
  expect(stored.get(installKey)).toBe("0b1f0c2e-6a4b-4c8e-9d2f-3a5b7c9d1e2f");
  expect(repaired.requests[0]!.body.evumi_id).toBe("0b1f0c2e-6a4b-4c8e-9d2f-3a5b7c9d1e2f");
});

test("unavailable storage falls back to cookieless delivery instead of inventing an identity", async () => {
  const phone = device({ failStorage: true });
  const tracker = createMobileTrackerRuntime(options({ identity: "install", storage: phone.storage }), phone.platform);
  const sent = tracker.trackScreen("Home");
  await phone.settle();
  expect(await sent).toEqual({ status: "sent", httpStatus: 202 });
  expect(phone.requests[0]!.body.evumi_id).toBeUndefined();
});

test("nothing is sent before consent, and withdrawing it drops buffered events and stored identifiers", async () => {
  const stored = new Map<string, string>([[queueKey(), JSON.stringify([{ payload: { n: "pageview", u: "app://app.example.com/Old", d: "app.example.com", evumi_event_id: "0b1f0c2e-6a4b-4c8e-9d2f-3a5b7c9d1e2f" }, created: base - 1000 }])], [installKey, "1b1f0c2e-6a4b-4c8e-9d2f-3a5b7c9d1e2f"]]);
  const phone = device({ stored });
  const tracker = createMobileTrackerRuntime(options({ identity: "install", storage: phone.storage, enabled: false }), phone.platform);
  expect(tracker.isEnabled()).toBe(false);
  expect(await tracker.trackScreen("Home")).toEqual({ status: "skipped" });
  expect(await tracker.track("Signup")).toEqual({ status: "skipped" });
  await phone.setActive(false);
  await phone.setActive(true);
  await phone.settle();
  expect(phone.requests).toHaveLength(0);
  // Starting without consent also clears what an earlier, consenting launch left behind.
  expect([...stored.keys()]).toEqual([]);

  await tracker.setEnabled(true);
  void tracker.trackScreen("Home");
  await phone.settle();
  const id = stored.get(installKey)!;
  expect(id).toMatch(UUID);
  expect(id).not.toBe("1b1f0c2e-6a4b-4c8e-9d2f-3a5b7c9d1e2f");
  expect(phone.requests).toHaveLength(1);

  // Offline: an event waits in the buffer, then consent is withdrawn.
  phone.replies.push(new Error("offline"));
  const waiting = tracker.track("Signup");
  await phone.settle();
  expect(stored.has(queueKey())).toBe(true);
  await tracker.setEnabled(false);
  expect(await waiting).toEqual({ status: "skipped" });
  expect([...stored.keys()]).toEqual([]);
  await phone.advance(120_000);
  await phone.setActive(false);
  expect(phone.requests).toHaveLength(2);
  expect(await tracker.trackScreen("Home")).toEqual({ status: "skipped" });
});

test("giving consent reports the screen the visitor is on, with the deep link that opened it", async () => {
  const phone = device();
  const tracker = createMobileTrackerRuntime(options({ enabled: false }), phone.platform);
  expect(await tracker.trackScreen("/welcome")).toEqual({ status: "skipped" });
  expect(await tracker.trackScreen("/offers/7?utm_source=push", { routeTemplate: "/offers/[id]", referrer: "https://news.example/" })).toEqual({ status: "skipped" });
  await phone.settle();
  expect(phone.requests).toHaveLength(0);
  await tracker.setEnabled(true);
  await phone.settle();
  expect(phone.requests.map(request => request.body)).toMatchObject([{ n: "pageview", u: "app://app.example.com/offers/:id?utm_source=push", r: "https://news.example/" }]);
  // The router reporting the same screen afterwards does not count it twice.
  expect(await tracker.trackScreen("/offers/7?utm_source=push", { routeTemplate: "/offers/[id]" })).toEqual({ status: "skipped" });
  // Withdrawn and granted again on the same screen: a new visit starts there.
  await tracker.setEnabled(false);
  await tracker.setEnabled(true);
  await phone.settle();
  expect(phone.requests.filter(request => request.body.n === "pageview")).toHaveLength(2);
});

test("a failed delivery is stored, retried with the same receipt and its age, and resumed by the next launch", async () => {
  const stored = new Map<string, string>();
  const phone = device({ stored });
  const tracker = createMobileTrackerRuntime(options({ storage: phone.storage }), phone.platform);
  phone.replies.push(new Error("Network request failed"), { status: 503, retryAfter: "5" });
  let outcome: unknown;
  void tracker.trackScreen("Home").then(result => { outcome = result; });
  await phone.settle();
  expect(phone.requests).toHaveLength(1);
  const saved = JSON.parse(stored.get(queueKey())!);
  expect(saved).toHaveLength(1);
  expect(saved[0].payload).toMatchObject({ n: "pageview", u: "app://app.example.com/Home", evumi_event_id: phone.requests[0]!.body.evumi_event_id });
  // First retry after about a second of backoff; the 503 then asks for five more.
  await phone.advance(1500);
  expect(phone.requests).toHaveLength(2);
  expect(phone.requests[1]!.body.evumi_event_id).toBe(phone.requests[0]!.body.evumi_event_id);
  expect(phone.requests[1]!.body.evumi_qt).toBeGreaterThanOrEqual(1000);
  await phone.advance(3000);
  expect(phone.requests).toHaveLength(2);
  expect(outcome).toBeUndefined();
  await phone.advance(3000);
  expect(phone.requests).toHaveLength(3);
  expect(phone.requests[2]!.body.evumi_qt).toBeGreaterThanOrEqual(6000);
  expect(outcome).toEqual({ status: "sent", httpStatus: 202 });
  expect(stored.has(queueKey())).toBe(false);

  // The app is killed while an event waits; the next launch within five minutes sends it first.
  phone.replies.push(new Error("offline"));
  void tracker.track("Signup");
  await phone.settle();
  const receipt = phone.requests.at(-1)!.body.evumi_event_id;
  tracker.destroy();
  await phone.settle();
  expect(JSON.parse(stored.get(queueKey())!)).toHaveLength(1);
  const relaunch = device({ stored });
  relaunch.sleep(phone.time + 60_000);
  const next = createMobileTrackerRuntime(options({ storage: relaunch.storage }), relaunch.platform);
  void next.trackScreen("Home");
  await relaunch.settle();
  expect(relaunch.requests.map(request => request.body.n)).toEqual(["Signup", "pageview"]);
  expect(relaunch.requests[0]!.body.evumi_event_id).toBe(receipt);
  expect(relaunch.requests[0]!.body.evumi_qt).toBeGreaterThanOrEqual(60_000);
  expect(relaunch.requests[0]!.body.evumi_qt).toBeLessThanOrEqual(300_000);
  expect(stored.has(queueKey())).toBe(false);
});

test("events older than the collector's five-minute limit expire instead of being sent late", async () => {
  const stored = new Map<string, string>();
  const phone = device({ stored }), errors: string[] = [];
  const tracker = createMobileTrackerRuntime(options({ storage: phone.storage, onError: error => errors.push(error.message) }), phone.platform);
  for (let i = 0; i < 40; i++) phone.replies.push(new Error("offline"));
  const lost = tracker.trackScreen("Home");
  await phone.advance(301_000);
  expect((await lost).status).toBe("error");
  expect(errors.some(message => message.includes("expired"))).toBe(true);
  expect(phone.requests.every(request => request.body.evumi_qt <= 300_000)).toBe(true);
  expect(stored.has(queueKey())).toBe(false);

  // A buffer left by a launch more than five minutes ago is discarded on the next one.
  stored.set(queueKey(), JSON.stringify([{ payload: { n: "pageview", u: "app://app.example.com/Old", d: "app.example.com", evumi_event_id: "0b1f0c2e-6a4b-4c8e-9d2f-3a5b7c9d1e2f" }, created: base - 301_000 }]));
  const relaunch = device({ stored });
  void createMobileTrackerRuntime(options({ storage: relaunch.storage }), relaunch.platform).trackScreen("Home");
  await relaunch.settle();
  expect(relaunch.requests.map(request => request.body.u)).toEqual(["app://app.example.com/Home"]);
});

test("the buffer is bounded: the 65th undelivered event is refused without growing memory or storage", async () => {
  const stored = new Map<string, string>();
  const phone = device({ stored }), errors: string[] = [];
  const tracker = createMobileTrackerRuntime(options({ storage: phone.storage, onError: error => errors.push(error.message) }), phone.platform);
  for (let i = 0; i < 80; i++) phone.replies.push(new Error("offline"));
  for (let i = 0; i < 64; i++) void tracker.track(`Event ${i}`);
  await phone.settle();
  expect((await tracker.track("One too many")).status).toBe("error");
  expect(errors).toEqual(["Tracker queue is full"]);
  expect(JSON.parse(stored.get(queueKey())!)).toHaveLength(64);
});

test("a destroyed tracker stops observing the app and sends nothing more", async () => {
  const phone = device();
  const tracker = createMobileTrackerRuntime(options(), phone.platform);
  void tracker.trackScreen("Home");
  await phone.settle();
  phone.sleep(5000);
  tracker.destroy();
  expect(phone.listeners.size).toBe(0);
  expect(tracker.isEnabled()).toBe(false);
  expect(await tracker.trackScreen("Detail")).toEqual({ status: "skipped" });
  await phone.settle();
  expect(phone.requests).toHaveLength(1);
});

test("a browser runtime keeps its own User-Agent and avoids a CORS preflight", async () => {
  const phone = device();
  const tracker = createMobileTrackerRuntime(options(), { ...phone.platform, userAgent: undefined });
  void tracker.trackScreen("Home");
  await phone.settle();
  expect(phone.requests[0]!.headers["content-type"]).toBe("text/plain");
  expect(phone.requests[0]!.headers["user-agent"]).toBeUndefined();
});

test("the generated User-Agent names OS, version, device class and app version, and nothing a bot rule could read", () => {
  expect(mobileUserAgent({ os: "ios", osVersion: "17.4", deviceType: "mobile" }, "2.3.1")).toBe("EvumiApp/2.3.1 (iPhone; iOS 17.4; Mobile)");
  expect(mobileUserAgent({ os: "ios", osVersion: "17_4_1", deviceType: "tablet" }, "v2.3.1 (45)")).toBe("EvumiApp/2.3.1-45 (iPad; iOS 17.4.1; Tablet)");
  expect(mobileUserAgent({ os: "android", osVersion: "14" }, "2024.10.1-beta.2+build7")).toBe("EvumiApp/2024.10.1-beta.2+build7 (Android 14; Mobile)");
  expect(mobileUserAgent({ os: "android", osVersion: "REL", deviceType: "tablet" })).toBe("EvumiApp (Android; Tablet)");
  // An app name passed by mistake, or a word the collector reads as a bot, never reaches the header.
  expect(mobileUserAgent({ os: "ios" }, "机器人 ChatBot 1.0")).toBe("EvumiApp/1.0 (iPhone; iOS; Mobile)");
  expect(mobileUserAgent({ os: "android", osVersion: "15" }, "3.2-robot")).toBe("EvumiApp/3.2 (Android 15; Mobile)");
  expect(mobileUserAgent({ os: "android", osVersion: "15" }, "crawler")).toBe("EvumiApp (Android 15; Mobile)");
  expect(mobileUserAgent({ os: "ios", osVersion: "18.0" }, "1".repeat(80))).toBe(`EvumiApp/${"1".repeat(32)} (iPhone; iOS 18.0; Mobile)`);
  expect(androidRelease(34)).toBe("14");
  expect(androidRelease(999)).toBeUndefined();
});

test("Expo Router segments become the route template", () => {
  expect(expoRouteTemplate([])).toBe("/");
  expect(expoRouteTemplate(["(tabs)", "users", "[id]"])).toBe("/(tabs)/users/[id]");
});

test("persisted retry buffer flushes on startup, flush(), and AppState resume without a new event", async () => {
  const receiptId = "0b1f0c2e-6a4b-4c8e-9d2f-3a5b7c9d1e2f";
  const persisted = JSON.stringify([
    {
      payload: {
        n: "JavaScript Error",
        u: "app://app.example.com/Home",
        d: "app.example.com",
        p: { fingerprint: "1111111111111111", origin: "own", source: "native", message: "fatal crash" },
        i: false,
        evumi_event_id: receiptId,
      },
      created: base - 10_000,
    },
  ]);

  // 1) Startup alone flushes persisted events even if no new screen or event is tracked.
  const stored1 = new Map<string, string>([[queueKey(), persisted]]);
  const phone1 = device({ stored: stored1 });
  const t1 = createMobileTrackerRuntime(options({ storage: phone1.storage }), phone1.platform);
  await phone1.settle();
  expect(phone1.requests).toHaveLength(1);
  expect(phone1.requests[0]!.body.evumi_event_id).toBe(receiptId);
  expect(stored1.has(queueKey())).toBe(false);
  t1.destroy();

  // 2) If startup fails offline, calling flush() or resuming AppState retries once backoff passes.
  const stored2 = new Map<string, string>([[queueKey(), persisted]]);
  const phone2 = device({ stored: stored2 });
  phone2.replies.push(new Error("offline"));
  const t2 = createMobileTrackerRuntime(options({ storage: phone2.storage }), phone2.platform);
  await phone2.settle();
  expect(phone2.requests).toHaveLength(1);
  expect(stored2.has(queueKey())).toBe(true);
  phone2.sleep(5000);
  t2.flush();
  await phone2.settle();
  expect(phone2.requests).toHaveLength(2);
  expect(stored2.has(queueKey())).toBe(false);
  t2.destroy();

  // 3) Same on AppState resume with no new event.
  const stored3 = new Map<string, string>([[queueKey(), persisted]]);
  const phone3 = device({ stored: stored3, active: false });
  phone3.replies.push(new Error("offline"));
  const t3 = createMobileTrackerRuntime(options({ storage: phone3.storage }), phone3.platform);
  await phone3.settle();
  expect(phone3.requests).toHaveLength(1);
  phone3.sleep(5000);
  await phone3.setActive(true);
  expect(phone3.requests).toHaveLength(2);
  expect(stored3.has(queueKey())).toBe(false);
  t3.destroy();
});

test("destroy() during async startup prevents writing installId or flushing persisted buffer", async () => {
  let resolveQueue!: (value: string | null) => void;
  const writes: string[] = [], removals: string[] = [];
  const persisted = JSON.stringify([
    {
      payload: {
        n: "Signup",
        u: "app://app.example.com/",
        d: "app.example.com",
        evumi_event_id: "0b1f0c2e-6a4b-4c8e-9d2f-3a5b7c9d1e2f",
      },
      created: base - 1000,
    },
  ]);
  const slowStorage: MobileStorage = {
    getItem: key => key === queueKey() ? new Promise(r => { resolveQueue = r; }) : null,
    setItem: key => { writes.push(key); },
    removeItem: key => { removals.push(key); },
  };
  const phone = device();
  const tracker = createMobileTrackerRuntime(options({ identity: "install", storage: slowStorage }), phone.platform);
  // Destroy immediately before storage.getItem resolves.
  tracker.destroy();
  resolveQueue(persisted);
  await phone.settle();
  expect(phone.requests).toHaveLength(0);
  expect(writes).toEqual([]);
  expect(removals).toEqual([]);
});

test("pre-consent errors do not consume maxPerPage, dedupe or noise budgets", async () => {
  const phone = device();
  const tracker = createMobileTrackerRuntime(
    options({ enabled: false, errors: { maxPerPage: 2, dedupeWindowMs: 60_000 } }),
    phone.platform,
  );
  // Fire repeated, distinct and noise errors before consent is granted.
  for (let i = 0; i < 5; i++) {
    expect((await tracker.captureException(new Error(`boom ${i}`))).status).toBe("skipped");
  }
  expect((await tracker.captureException({ message: "Script error." })).status).toBe("skipped");
  await phone.settle();
  expect(phone.requests).toHaveLength(0);

  // Grant consent: all budgets are still intact and the same errors can now be captured.
  await tracker.setEnabled(true);
  expect((await tracker.captureException(new Error("boom 0"))).status).toBe("sent");
  expect((await tracker.captureException(new Error("boom 1"))).status).toBe("sent");
  expect((await tracker.captureException({ message: "Script error." })).status).toBe("sent");
  // Now maxPerPage (2) is actually reached.
  expect((await tracker.captureException(new Error("boom 2"))).status).toBe("skipped");
  await phone.settle();
  expect(phone.requests.filter(r => r.body.n === "JavaScript Error")).toHaveLength(3);
  tracker.destroy();
});
