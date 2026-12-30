import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsStore } from "@evumi/analytics";
import type { BotReceipt, Receipt } from "@evumi/shared";
import { createAnalyticsRuntime } from "./runtime";

const dirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const secret = "s".repeat(32);
const at = Date.UTC(2026, 9, 1, 12, 0, 0);

function makeConfig(dataDir: string) {
  return {
    appUrl: "http://localhost:8787",
    port: 8787,
    sqlitePath: join(dataDir, "control.sqlite"),
    redisUrl: "redis://localhost:6379/0",
    analyticsUrl: "http://localhost:8788",
    analyticsPort: 8788,
    dataDir,
    importsDir: join(dataDir, "imports"),
    authSecret: "a".repeat(32),
    internalSecret: secret,
    trustProxy: false,
    allowSignup: false,
  };
}

function makeReceipt(overrides: Partial<Receipt> = {}): Receipt {
  return {
    id: crypto.randomUUID(),
    sequence: "1",
    receivedAt: at,
    siteId: "site-rt",
    teamId: "team-rt",
    visitorId: "v1",
    previousVisitorId: "v1",
    name: "Purchase",
    hostname: "shop.test",
    pathname: "/checkout",
    referrer: "",
    source: "Google",
    props: { plan: "pro", secret_token: "hide-me", email: "user@example.com" },
    interactive: true,
    scrollDepth: null,
    engagementTime: 0,
    trackerVersion: 3,
    utmSource: "",
    utmMedium: "",
    utmCampaign: "",
    utmContent: "",
    utmTerm: "",
    browser: "Chrome",
    os: "macOS",
    device: "Desktop",
    country: "US",
    revenue: { amount: "25.00", currency: "USD" },
    ...overrides,
  };
}

function post(
  runtime: ReturnType<typeof createAnalyticsRuntime>,
  path: string,
  body: unknown,
) {
  return runtime.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
  );
}

test("POST /stats/query succeeds when exchangeRates is omitted and validates when provided", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-runtime-test-"));
  dirs.push(dir);
  const seed = await AnalyticsStore.open(dir);
  await seed.ingest({
    id: "rt-seed-1",
    teamId: "team-rt",
    events: [
      makeReceipt({ id: "e-usd", sequence: "1", visitorId: "v1", revenue: { amount: "25.00", currency: "USD" } }),
      makeReceipt({ id: "e-eur", sequence: "2", visitorId: "v2", receivedAt: at + 1000, revenue: { amount: "40.00", currency: "EUR" } }),
    ],
  });
  await seed.close();

  const runtime = createAnalyticsRuntime(makeConfig(dir), { startConsumers: false });
  await runtime.open();
  closers.push(() => runtime.close());

  // Omitting both reportingCurrency and exchangeRates must succeed (not 400).
  const resNoRates = await post(runtime, "/stats/query", {
    teamId: "team-rt",
    siteId: "site-rt",
    timezone: "UTC",
    query: {
      site_id: "shop.test",
      date_range: ["2026-10-01", "2026-10-01"],
      metrics: ["visitors", "events"],
    },
    goals: [],
  });
  expect(resNoRates.status).toBe(200);
  expect((await resNoRates.json()).results).toEqual([{ dimensions: [], metrics: [2, 2] }]);

  // Providing reportingCurrency without exchangeRates must also succeed.
  const resRepOnly = await post(runtime, "/stats/query", {
    teamId: "team-rt",
    siteId: "site-rt",
    timezone: "UTC",
    reportingCurrency: "USD",
    query: {
      site_id: "shop.test",
      date_range: ["2026-10-01", "2026-10-01"],
      metrics: ["visitors", "total_revenue"],
    },
    goals: [],
  });
  expect(resRepOnly.status).toBe(200);
  const repOnlyBody = await resRepOnly.json();
  expect(repOnlyBody.results).toEqual([{ dimensions: [], metrics: [2, null] }]);
  expect(repOnlyBody.meta.metric_warnings.total_revenue.code).toBe("mixed_currencies_without_rates");

  // Providing valid exchangeRates converts cleanly.
  const resWithRates = await post(runtime, "/stats/query", {
    teamId: "team-rt",
    siteId: "site-rt",
    timezone: "UTC",
    reportingCurrency: "USD",
    exchangeRates: { EUR: 1.1 },
    query: {
      site_id: "shop.test",
      date_range: ["2026-10-01", "2026-10-01"],
      metrics: ["total_revenue"],
    },
    goals: [],
  });
  expect(resWithRates.status).toBe(200);
  expect((await resWithRates.json()).results).toEqual([
    { dimensions: [], metrics: [{ value: 69, currency: "USD" }] },
  ]);

  // Invalid exchangeRates still returns 400.
  const resBadRates = await post(runtime, "/stats/query", {
    teamId: "team-rt",
    siteId: "site-rt",
    timezone: "UTC",
    reportingCurrency: "USD",
    exchangeRates: { USD: 1.5 },
    query: {
      site_id: "shop.test",
      date_range: ["2026-10-01", "2026-10-01"],
      metrics: ["visitors"],
    },
    goals: [],
  });
  expect(resBadRates.status).toBe(400);
});

test("POST /bots filters by category server-side and rejects invalid categories with 400", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-runtime-bots-"));
  dirs.push(dir);
  const now = Date.now();
  const seed = await AnalyticsStore.open(dir);
  const botEvents: BotReceipt[] = [
    { id: "b1", teamId: "team-rt", siteId: "site-rt", receivedAt: now, name: "pageview", hostname: "shop.test", pathname: "/", bot: "GPTBot", category: "ai_crawler", detector: "both" },
    { id: "b2", teamId: "team-rt", siteId: "site-rt", receivedAt: now, name: "pageview", hostname: "shop.test", pathname: "/docs", bot: "Googlebot", category: "crawler", detector: "both" },
    { id: "b3", teamId: "team-rt", siteId: "site-rt", receivedAt: now, name: "pageview", hostname: "shop.test", pathname: "/api", bot: "HeadlessChrome", category: "automation", detector: "isbot" },
  ];
  await seed.ingestBots({ id: "rt-bots", teamId: "team-rt", events: botEvents });
  await seed.close();

  const runtime = createAnalyticsRuntime(makeConfig(dir), { startConsumers: false });
  await runtime.open();
  closers.push(() => runtime.close());

  const base = {
    teamId: "team-rt",
    siteId: "site-rt",
    timezone: "UTC",
    start: now - 3600_000,
    end: now + 10_000,
  };

  const aiOnly = await post(runtime, "/bots", { ...base, category: "ai_crawler" });
  expect(aiOnly.status).toBe(200);
  const aiBody = await aiOnly.json();
  expect(aiBody).toMatchObject({ total: 1, events: 1, counted: 0 });
  expect(aiBody.rows[0]).toMatchObject({ bot: "GPTBot", category: "ai_crawler" });

  const autoOnly = await post(runtime, "/bots", { ...base, category: "automation" });
  expect(autoOnly.status).toBe(200);
  expect(await autoOnly.json()).toMatchObject({ total: 1, events: 1, counted: 1 });

  const invalid = await post(runtime, "/bots", { ...base, category: "not_a_category" });
  expect(invalid.status).toBe(400);
});

test("POST /lifecycle/export-events strips hiddenProperties in CSV and NDJSON and rejects invalid input", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-runtime-export-"));
  dirs.push(dir);
  const seed = await AnalyticsStore.open(dir);
  await seed.ingest({
    id: "rt-export-seed",
    teamId: "team-rt",
    events: [makeReceipt()],
  });
  await seed.close();

  const runtime = createAnalyticsRuntime(makeConfig(dir), { startConsumers: false });
  await runtime.open();
  closers.push(() => runtime.close());

  const ndjsonRes = await post(runtime, "/lifecycle/export-events", {
    teamId: "team-rt",
    siteId: "site-rt",
    start: at - 1000,
    end: at + 1000,
    format: "ndjson",
    hiddenProperties: ["secret_token", "email"],
  });
  expect(ndjsonRes.status).toBe(200);
  const ndjsonBody = await ndjsonRes.json();
  const row = JSON.parse(ndjsonBody.content.trim());
  expect(row.props).toEqual({ plan: "pro" });

  const csvRes = await post(runtime, "/lifecycle/export-events", {
    teamId: "team-rt",
    siteId: "site-rt",
    start: at - 1000,
    end: at + 1000,
    format: "csv",
    hiddenProperties: ["secret_token"],
  });
  expect(csvRes.status).toBe(200);
  const csvBody = await csvRes.json();
  expect(csvBody.content).not.toContain("secret_token");
  expect(csvBody.content).not.toContain("hide-me");
  expect(csvBody.content).toContain("plan");
  expect(csvBody.content).toContain("email");

  const badRes = await post(runtime, "/lifecycle/export-events", {
    teamId: "team-rt",
    siteId: "site-rt",
    start: at - 1000,
    end: at + 1000,
    format: "ndjson",
    hiddenProperties: "not-an-array",
  });
  expect(badRes.status).toBe(400);
});

test("analytics runtime sweeps orphaned import-work temp directories on startup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-rt-import-work-"));
  dirs.push(dir);
  const orphanDir = join(dir, "import-work", "abandoned-job");
  mkdirSync(orphanDir, { recursive: true });
  writeFileSync(join(orphanDir, "2024-03-01.jsonl"), "[]\n");
  expect(existsSync(orphanDir)).toBe(true);

  const runtime = createAnalyticsRuntime(makeConfig(dir), { startConsumers: false });
  await runtime.open();
  closers.push(() => runtime.close());
  expect(existsSync(join(dir, "import-work"))).toBe(false);
});

test("POST /session-timeline rejects empty, whitespace-only, and missing sessionId with 400", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-rt-timeline-"));
  dirs.push(dir);
  const seed = await AnalyticsStore.open(dir);
  await seed.ingest({
    id: "rt-timeline-seed",
    teamId: "team-rt",
    events: [
      makeReceipt({
        id: "sessionless-pay",
        name: "Payment",
        pathname: "",
        source: "Unattributed payment",
        interactive: false,
        paymentWebhook: true,
      }),
    ],
  });
  await seed.close();

  const runtime = createAnalyticsRuntime(makeConfig(dir), { startConsumers: false });
  await runtime.open();
  closers.push(() => runtime.close());

  const base = {
    teamId: "team-rt",
    siteId: "site-rt",
    timezone: "UTC",
    start: at - 3600_000,
    end: at + 3600_000,
  };
  for (const payload of [
    { ...base, sessionId: "" },
    { ...base, sessionId: "   " },
    { ...base },
    { ...base, sessionId: 123 },
  ]) {
    const res = await post(runtime, "/session-timeline", payload);
    expect(res.status).toBe(400);
  }
});

test("a request's cancellation leaves no listener behind, and a closing runtime cancels reports", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-rt-cancel-"));
  dirs.push(dir);
  const runtime = createAnalyticsRuntime(makeConfig(dir), { startConsumers: false });
  await runtime.open();
  const body = JSON.stringify({ teamId: "team-rt", siteId: "site-rt", timezone: "UTC", start: at - 3600_000, end: at + 3600_000 });
  const request = () => new Request("http://localhost/overview-totals", { method: "POST", body,
    headers: { authorization: `Bearer ${makeConfig(dir).internalSecret}`, "content-type": "application/json" } });
  // A combined signal that outlives its request would leak memory on every report.
  const any = spyOn(AbortSignal, "any"), served = request(), listeners = new Set<unknown>();
  const { signal } = served, add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = ((type: string, listener: any, options: any) => { listeners.add(listener); add(type as "abort", listener, options); }) as typeof signal.addEventListener;
  signal.removeEventListener = ((type: string, listener: any) => { listeners.delete(listener); remove(type as "abort", listener); }) as typeof signal.removeEventListener;
  expect((await runtime.fetch(served)).status).toBe(200);
  expect(listeners.size).toBe(0);
  expect(any).not.toHaveBeenCalled();
  any.mockRestore();
  const cancelled = new AbortController();
  cancelled.abort();
  expect((await runtime.fetch(new Request(request(), { signal: cancelled.signal }))).status).toBe(499);
  const closing = runtime.close();
  expect((await runtime.fetch(request())).status).toBe(499);
  await closing;
});

test("analytics entrypoint validates HTTP_IDLE_TIMEOUT_SECONDS before opening storage", async () => {
  for (const bad of ["0", "256", "abc"]) {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "index.ts")], {
      env: {
        ...process.env,
        HTTP_IDLE_TIMEOUT_SECONDS: bad,
        BETTER_AUTH_SECRET: "x".repeat(32),
        INTERNAL_API_SECRET: "y".repeat(32),
        EVUMI_OWNERSHIP: "",
        EVUMI_HANDOFF: "",
        ANALYTICS_PORT: "0",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await child.exited).not.toBe(0);
    expect(await new Response(child.stderr).text()).toContain(
      "HTTP_IDLE_TIMEOUT_SECONDS must be an integer between 1 and 255",
    );
  }
});
