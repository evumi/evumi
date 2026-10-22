import { afterEach, expect, test } from "bun:test";
import { resendNotificationSender } from "./email";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
function respond(status: number, body: unknown, seen: Request[] = []) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(new Request(input, init));
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return seen;
}
const mail = { to: "ops@example.test", subject: "Daily", text: "t", html: "<p>t</p>", idempotencyKey: "evumi-delivery-1" };

test("notification email sends with the delivery idempotency key", async () => {
  const seen = respond(200, { id: "re_123" });
  const send = resendNotificationSender({ apiKey: "re_test", from: "Evumi <mail@example.test>" });
  expect(await send(mail)).toEqual({ status: "accepted", messageId: "re_123" });
  expect(seen[0]!.headers.get("idempotency-key")).toBe("evumi-delivery-1");
  expect(await seen[0]!.json()).toMatchObject({ to: "ops@example.test", subject: "Daily", from: "Evumi <mail@example.test>" });
});

test("notification email classifies provider errors without exposing their messages", async () => {
  const send = resendNotificationSender({ apiKey: "re_test", from: "mail@example.test" });
  const cases: [number, string, unknown][] = [
    [429, "rate_limit_exceeded", { status: "retrying", code: "provider_rate_limited" }],
    [429, "daily_quota_exceeded", { status: "failed", code: "provider_quota_exceeded" }],
    [403, "invalid_from_address", { status: "failed", code: "email_configuration_invalid" }],
    [422, "validation_error", { status: "failed", code: "provider_rejected" }],
    [500, "internal_server_error", { status: "retrying", code: "provider_unavailable" }],
  ];
  for (const [status, name, expected] of cases) {
    respond(status, { statusCode: status, name, message: "ops@example.test is invalid" });
    const outcome = await send(mail);
    expect(outcome).toEqual(expected as any);
    expect(JSON.stringify(outcome)).not.toContain("ops@");
  }
  globalThis.fetch = (async () => { throw new TypeError("network down"); }) as unknown as typeof fetch;
  expect((await send(mail)).status).toBe("retrying");
  globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
  expect(await resendNotificationSender({ apiKey: "re_test", from: "mail@example.test" }, 20)(mail))
    .toEqual({ status: "retrying", code: "delivery_timeout" });
});


test("notification email sends inline PNG attachments by content id", async () => {
  const seen = respond(200, { id: "re_chart" });
  const send = resendNotificationSender({ apiKey: "re_test", from: "mail@example.test" });
  const png = Buffer.from([137, 80, 78, 71]);
  await send({ ...mail, html: '<img src="cid:trend-0">', attachments: [{ filename: "trend.png", content: png, contentType: "image/png", contentId: "trend-0" }] });
  const payload = await seen[0]!.json() as any;
  expect(payload.html).toContain("cid:trend-0");
  expect(payload.attachments).toEqual([{ filename: "trend.png", content: png.toString("base64"), content_type: "image/png", content_id: "trend-0" }]);
});
