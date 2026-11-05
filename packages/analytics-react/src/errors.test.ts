import { describe, expect, test } from "bun:test";
import { EvumiError, errorFromResponse } from "./errors";

describe("errorFromResponse", () => {
  test("keeps the server code, message and field", async () => {
    const response = new Response(
      JSON.stringify({ error: { code: "invalid", message: "end must be after start", field: "end" } }),
      { status: 400 },
    );
    const error = await errorFromResponse(response);
    expect(error).toBeInstanceOf(EvumiError);
    expect(error.code).toBe("invalid");
    expect(error.message).toBe("end must be after start");
    expect(error.field).toBe("end");
    expect(error.status).toBe(400);
  });

  test("passes through analytics-specific codes", async () => {
    const response = new Response(JSON.stringify({ error: { code: "analytics_reauth_required", message: "x" } }), {
      status: 409,
    });
    expect((await errorFromResponse(response)).code).toBe("analytics_reauth_required");
  });

  test.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [404, "not_found"],
    [429, "rate_limited"],
    [503, "unavailable"],
    [500, "request_failed"],
  ])("falls back to a code for status %i when the body is empty", async (status, code) => {
    const error = await errorFromResponse(new Response("<html>", { status }));
    expect(error.code).toBe(code);
    expect(error.status).toBe(status);
  });

  test("reads Retry-After seconds for rate limits", async () => {
    const response = new Response("", { status: 429, headers: { "retry-after": "30" } });
    expect((await errorFromResponse(response)).retryAfter).toBe(30);
  });
});
