import { test, expect } from "bun:test";
import { deflateSync } from "node:zlib";
import { open, parseKey } from "@evumi/honk";
import type { NotificationMessage } from "@evumi/shared";
import { validProviderParameters } from "@evumi/shared";
import {
  HONK_MAX_COMPRESSED_BYTES,
  HONK_MAX_RAW_BYTES,
  renderHonkCard,
} from "./notification-honk";
import { NotificationTransportError, sendNotification } from "./notification-providers";

const metrics = ["visitors", "pageviews", "visits", "views_per_visit", "visit_duration", "bounce_rate"];
const site = (domain: string, page = "/") => ({
  siteId: domain,
  domain,
  timezone: "Asia/Shanghai",
  start: Date.UTC(2026, 9, 19, 16),
  end: Date.UTC(2026, 9, 20, 16),
  values: { visitors: 684, pageviews: 1246, visits: 732, views_per_visit: 1.7, visit_duration: 102, bounce_rate: 61.8 },
  comparison: { metrics, results: [{ deltas: metrics.map((_, i) => ({ change: i - 2.5 })) }] },
  topSources: { results: [{ dimensions: ["Google"], metrics: [312] }] },
  topPages: { results: [{ dimensions: [page], metrics: [402] }] },
  series: Array.from({ length: 24 }, (_, i) => ({ label: `2026-10-20 ${String(i).padStart(2, "0")}:00:00`, visitors: (i * 7) % 45 })),
});
const message = (data: Record<string, unknown>, title = "Daily"): NotificationMessage => ({
  schemaVersion: 1,
  title,
  text: "douni.one\nVisitors: 684",
  reportUrl: "https://evumi.example/douni.one",
  data,
  observedAt: 1,
});
const within = (html: string) =>
  Buffer.byteLength(html) <= HONK_MAX_RAW_BYTES &&
  deflateSync(html, { level: 9 }).byteLength <= HONK_MAX_COMPRESSED_BYTES;

test("a daily report becomes a card with the email's metrics and an inline SVG trend", () => {
  const card = renderHonkCard(message({ kind: "daily", template: "overview", language: "zh", metrics, sites: [site("douni.one")] }));
  expect(card.title).toBe("douni.one · 日报");
  expect(card.body).toBe("douni.one · 独立访客 684 (−2.5%)");
  expect(card.html).toContain("<svg viewBox=");
  expect(card.html).toContain("1m 42s");
  expect(card.html).toContain("var(--tg-theme-text-color)");
  expect(card.html).toContain('href="https://evumi.example/douni.one"');
  expect(card.html).not.toMatch(/<script|data:image/);
  expect(within(card.html!)).toBe(true);
});

test("report text cannot inject markup or {{key}} placeholders", () => {
  const card = renderHonkCard(
    message({ kind: "daily", template: "trend", language: "en", metrics, sites: [site("douni.one", "/<img src=x>{{token}}")] }),
  );
  expect(card.html).not.toContain("<img");
  expect(card.html).not.toContain("{{");
  expect(card.html).toContain("&lt;img src=x&gt;&#123;&#123;token&#125;&#125;");
});

test("large reports shed charts and rankings to fit, never exceeding Honk's limits", () => {
  const sites = Array.from({ length: 10 }, (_, i) =>
    site(`site-${i}-${"x".repeat(40)}.example`, `/${crypto.randomUUID()}/${crypto.randomUUID()}`),
  );
  for (const template of ["overview", "trend", "sites"]) {
    const card = renderHonkCard(message({ kind: "weekly", template, language: "en", metrics, sites }, "All sites"));
    if (card.html) expect(within(card.html)).toBe(true);
    else expect(card.body).toContain("Visitors: 684");
  }
});

test("alerts state the condition and badge recovery without repeating the prefix", () => {
  const alert = { metric: "visitors", operator: "below", threshold: 10, windowMinutes: 60 };
  const fired = renderHonkCard(
    message({ kind: "threshold", language: "en", sites: [site("douni.one")], alert: { ...alert, recovered: false } }, "Traffic drop"),
  );
  expect(fired.html).toContain("Triggered");
  expect(fired.html).toContain("Unique visitors below 10 · last 1 h");
  const recovered = renderHonkCard(
    message({ kind: "threshold", language: "zh", sites: [site("douni.one")], alert: { ...alert, recovered: true } }, "已恢复：访客骤降"),
  );
  expect(recovered.title).toBe("已恢复：访客骤降");
  expect(recovered.html).toContain("已恢复");
  expect(recovered.html).not.toContain("已恢复：访客骤降");
});

test("Honk posts to the configured gateway with a stable id and reads string message ids", async () => {
  const parameters = validProviderParameters("honk", { token: "abc123:Gw2K7mxSecret" });
  const sent: { url: string; body: any }[] = [];
  const transport = async (url: string, body: string) => {
    sent.push({ url, body: JSON.parse(body) });
    return { status: 200, body: '{"ok":true,"result":{"message_id":"m_7Kx2"}}' };
  };
  const alertMessage = message({
    kind: "threshold",
    language: "en",
    sites: [site("douni.one")],
    alert: { metric: "visitors", operator: "below", threshold: 10, windowMinutes: 60, recovered: false },
  });
  const first = await sendNotification("honk", parameters, alertMessage, "delivery-1", transport, 5);
  await sendNotification("honk", parameters, alertMessage, "delivery-1", transport, 6);
  expect(first).toEqual({ status: "accepted", receipt: { provider: "honk", acceptedAt: 5, messageId: "m_7Kx2" } });
  expect(sent[0]!.url).toBe("https://honk.evumi.dev/botabc123:Gw2K7mxSecret/sendMessage");
  expect(sent[0]!.body.id).toMatch(/^evumi-[0-9a-f]{40}$/);
  expect(sent[1]!.body.id).toBe(sent[0]!.body.id);
  expect(sent[0]!.body).toMatchObject({ level: "timeSensitive", url: "https://evumi.example/douni.one" });
  expect(sent[0]!.body.html).toContain("Triggered");
  // The token is never part of the payload itself.
  expect(JSON.stringify(sent[0]!.body)).not.toContain("Gw2K7mxSecret");
});

test("Honk business errors and rate limits map like Telegram's envelope", async () => {
  const parameters = validProviderParameters("honk", { token: "abc123:Gw2K7mxSecret" });
  const reply = (status: number, body: string) => async () => ({ status, body });
  const test = message({ test: true }, "Evumi test notification");
  expect(
    await sendNotification("honk", parameters, test, "d", reply(200, '{"ok":false,"error_code":400,"description":"WIDGET_TOO_LARGE"}')),
  ).toEqual({ status: "failed", code: "provider_business_error" });
  expect(
    await sendNotification("honk", parameters, test, "d", reply(401, '{"ok":false,"error_code":401}')),
  ).toEqual({ status: "failed", code: "invalid_credentials" });
  expect(
    (await sendNotification("honk", parameters, test, "d", reply(429, '{"ok":false,"error_code":429,"parameters":{"retry_after":3}}'))).status,
  ).toBe("retrying");
});

test("Honk tokens and gateways are validated before storage", () => {
  for (const token of ["abc", "abc:short", "abc:has/slash", "abc:has?query", "a b:Gw2K7mxSecret"])
    expect(() => validProviderParameters("honk", { token })).toThrow();
  expect(() =>
    validProviderParameters("honk", { token: "abc:Gw2K7mxSecret", serverUrl: "https://honk.example/path" }),
  ).toThrow();
  expect(() =>
    validProviderParameters("honk", { token: "abc:Gw2K7mxSecret", serverUrl: "http://honk.example" }),
  ).toThrow();
});

test("the trend caption is a complete statement without the SVG", () => {
  const card = renderHonkCard(message({ kind: "daily", template: "overview", language: "en", metrics, sites: [site("douni.one")] }));
  const withoutSvg = card.html!.replace(/<svg[\s\S]*?<\/svg>/g, "");
  expect(withoutSvg).toContain("By hour · 00:00–23:00 · Peak 43 (19:00)");
  expect(withoutSvg).not.toContain("0–50");
});

test("change alerts show the change the rule was judged on", () => {
  const card = renderHonkCard(
    message({
      kind: "change",
      language: "en",
      sites: [site("douni.one")],
      alert: { metric: "visitors", operator: "below", threshold: -50, windowMinutes: 60, recovered: false, values: { "douni.one": -80 } },
    }),
  );
  expect(card.html).toContain("−80.0%");
  expect(card.body).toContain("(−80.0%)");
  expect(card.html).not.toContain("−2.5%");
});

test("Honk gateway timeouts retry: a resend reuses the id and replaces the message", async () => {
  const parameters = validProviderParameters("honk", { token: "abc123:Gw2K7mxSecret" });
  expect(
    (await sendNotification("honk", parameters, message({ test: true }), "d", async () => ({ status: 504, body: "" }))).status,
  ).toBe("retrying");
});

test("banner text is cut by code point, never inside an emoji", () => {
  const card = renderHonkCard({ ...message({ test: true }), title: `${"a".repeat(255)}🚀🚀` });
  expect(card.title).toBe(`${"a".repeat(255)}🚀`);
  expect(card.title).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
});

test("the trend SVG carries an accessible title", () => {
  const card = renderHonkCard(message({ kind: "daily", template: "overview", language: "en", metrics, sites: [site("douni.one")] }));
  expect(card.html).toContain("<title>Unique visitors · By hour · 00:00–23:00 · Peak 43 (19:00)</title>");
});

test("Honk defaults to honk.evumi.dev when serverUrl is omitted or blank and honors custom origins", async () => {
  expect(validProviderParameters("honk", { token: "abc123:Gw2K7mxSecret" }).serverUrl).toBe("https://honk.evumi.dev");
  expect(validProviderParameters("honk", { token: "abc123:Gw2K7mxSecret", serverUrl: "" }).serverUrl).toBe("https://honk.evumi.dev");
  const custom = validProviderParameters("honk", { token: "abc123:Gw2K7mxSecret", serverUrl: "https://push.selfhost.dev/" });
  const urls: string[] = [];
  const outcome = await sendNotification(
    "honk",
    custom,
    message({ test: true }, "Evumi test notification"),
    "delivery-custom",
    async (url) => {
      urls.push(url);
      return { status: 200, body: '{"ok":true,"result":{"message_id":42}}' };
    },
    10,
  );
  expect(outcome).toEqual({ status: "accepted", receipt: { provider: "honk", acceptedAt: 10, messageId: "42" } });
  expect(urls).toEqual(["https://push.selfhost.dev/botabc123:Gw2K7mxSecret/sendMessage"]);
});

test("Honk seals content end-to-end with AES-256-GCM when encryptionKey is configured", async () => {
  const rawKey = new Uint8Array(32);
  for (let i = 0; i < 32; i++) rawKey[i] = i + 1;
  const keyB64 = Buffer.from(rawKey).toString("base64");
  const keyB64Url = Buffer.from(rawKey).toString("base64url");
  expect(validProviderParameters("honk", { token: "abc123:Gw2K7mxSecret", encryptionKey: `  ${keyB64Url}  ` }).encryptionKey).toBe(keyB64Url);

  const parameters = validProviderParameters("honk", {
    token: "abc123:Gw2K7mxSecret",
    encryptionKey: keyB64,
  });
  const sent: { url: string; body: any }[] = [];
  const transport = async (url: string, body: string) => {
    sent.push({ url, body: JSON.parse(body) });
    return { status: 200, body: '{"ok":true,"result":{"message_id":"m_e2ee"}}' };
  };
  const alertMessage = message({
    kind: "threshold",
    language: "en",
    sites: [site("douni.one")],
    alert: { metric: "visitors", operator: "below", threshold: 10, windowMinutes: 60, recovered: false },
  });
  const outcome = await sendNotification("honk", parameters, alertMessage, "delivery-e2ee", transport, 7);
  expect(outcome).toEqual({ status: "accepted", receipt: { provider: "honk", acceptedAt: 7, messageId: "m_e2ee" } });

  const wire = sent[0]!.body;
  // Gateway only sees routing metadata and ciphertext — no plaintext title, body, HTML, or URL.
  expect(typeof wire.ciphertext).toBe("string");
  expect(wire.level).toBe("timeSensitive");
  expect(wire.id).toMatch(/^evumi-[0-9a-f]{40}$/);
  expect(wire.title).toBeUndefined();
  expect(wire.body).toBeUndefined();
  expect(wire.html).toBeUndefined();
  expect(wire.url).toBeUndefined();
  const wireJson = JSON.stringify(wire);
  expect(wireJson).not.toContain("douni.one");
  expect(wireJson).not.toContain("Triggered");
  expect(wireJson).not.toContain("Gw2K7mxSecret");
  expect(wireJson).not.toContain(keyB64);

  // Decrypting with @evumi/honk open() and the botId AAD restores the exact card payload.
  const decrypted = JSON.parse(await open(parseKey(keyB64), "abc123", wire.ciphertext));
  expect(decrypted.title).toBe("Daily");
  expect(decrypted.url).toBe("https://evumi.example/douni.one");
  expect(decrypted.html).toContain("Triggered");
  expect(decrypted.html).toContain("douni.one");
  await expect(open(parseKey(keyB64), "wrongBot", wire.ciphertext)).rejects.toThrow();
});

test("Honk rejects invalid encryption keys and preserves SSRF transport errors", async () => {
  for (const badKey of ["not-base64!!!", Buffer.alloc(16, 1).toString("base64"), Buffer.alloc(48, 1).toString("base64")])
    expect(() => validProviderParameters("honk", { token: "abc123:Gw2K7mxSecret", encryptionKey: badKey })).toThrow();

  const parameters = validProviderParameters("honk", {
    token: "abc123:Gw2K7mxSecret",
    serverUrl: "https://push.selfhost.dev",
    encryptionKey: Buffer.alloc(32, 7).toString("base64"),
  });
  const outcome = await sendNotification(
    "honk",
    parameters,
    message({ test: true }),
    "delivery-ssrf",
    async () => {
      throw new NotificationTransportError("destination_blocked", false);
    },
  );
  expect(outcome).toEqual({ status: "failed", code: "destination_blocked" });
});
