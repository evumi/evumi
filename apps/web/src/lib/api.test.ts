import { afterEach, describe, expect, test } from "bun:test";
import { api, ApiError, apiErrorMessage, isTwoFactorRequired, readJson } from "./api";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
function respond(body: BodyInit | null, init: ResponseInit) {
  globalThis.fetch = (async () => new Response(body, init)) as unknown as typeof fetch;
}
async function failure(run: () => Promise<unknown>): Promise<ApiError> {
  try { await run(); } catch (error) { return error as ApiError; }
  throw new Error("the request did not fail");
}
const page = "<!doctype html><html><body><h1>503 Not ready</h1><p>This application has no healthy instance yet.</p></body></html>";

describe("api", () => {
  test("returns the API's JSON", async () => {
    respond(JSON.stringify({ sites: [{ id: "s1" }] }), { status: 200, headers: { "content-type": "application/json" } });
    expect(await api<{ sites: { id: string }[] }>("/api/sites")).toEqual({ sites: [{ id: "s1" }] });
  });

  test("keeps the API's own error and status", async () => {
    respond(JSON.stringify({ error: "Site not found" }), { status: 404 });
    const error = await failure(() => api("/api/sites/x"));
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(404);
    expect(error.message).toBe("Site not found");
    respond(JSON.stringify({ message: "Validation failed" }), { status: 422 });
    expect((await failure(() => api("/api/sites", {}))).message).toBe("Validation failed");
  });

  test("carries the server's reason code, so a team's two-factor refusal is told from other 403s", async () => {
    respond(JSON.stringify({ error: "This team requires two-factor authentication. Enable it under Settings → Security to continue.", code: "two_factor_required" }), { status: 403 });
    const refused = await failure(() => api("/api/site-access/example.com"));
    expect(refused.status).toBe(403);
    expect(refused.code).toBe("two_factor_required");
    expect(isTwoFactorRequired(refused)).toBe(true);
    respond(JSON.stringify({ error: "Team administrator access required" }), { status: 403 });
    const forbidden = await failure(() => api("/api/teams/t/security"));
    expect(forbidden.code).toBeUndefined();
    expect(isTwoFactorRequired(forbidden)).toBe(false);
    // The code alone is not enough: a different status is a different failure.
    respond(JSON.stringify({ error: "x", code: "two_factor_required" }), { status: 500 });
    expect(isTwoFactorRequired(await failure(() => api("/api/x")))).toBe(false);
    expect(isTwoFactorRequired(new Error("two_factor_required"))).toBe(false);
  });

  // What the edge answers when every replica is out: an HTML page, on pages and API alike.
  for (const status of [502, 503, 504]) {
    test(`a gateway's ${status} page is a retryable error with its status, never a parse error`, async () => {
      respond(page, { status, headers: { "content-type": "text/html" } });
      const error = await failure(() => api("/api/sites"));
      expect(error).toBeInstanceOf(ApiError);
      expect(error.status).toBe(status);
      expect(error.message).toBe(apiErrorMessage(503, undefined));
      expect(error.message).not.toContain("<");
      expect(error.message).not.toContain("Unexpected token");
      expect(error.message).not.toContain("healthy instance");
    });
  }

  test("an empty or cut-off error body still fails with the status", async () => {
    respond("", { status: 500 });
    expect((await failure(() => api("/api/x"))).status).toBe(500);
    respond('{"error":"trunc', { status: 400 });
    const error = await failure(() => api("/api/x"));
    expect(error.status).toBe(400);
    expect(error.message).not.toContain("JSON");
    respond(null, { status: 429 });
    expect((await failure(() => api("/api/x"))).message).toBe(apiErrorMessage(429, undefined));
  });

  test("an error body that is JSON but not the API's shape shows nothing of it", async () => {
    respond(JSON.stringify(["internal", "stack"]), { status: 500 });
    expect((await failure(() => api("/api/x"))).message).toBe(apiErrorMessage(500, undefined));
    respond(JSON.stringify({ error: { code: 1, secret: "token" } }), { status: 500 });
    expect((await failure(() => api("/api/x"))).message).not.toContain("token");
  });

  test("a success that is not JSON is an error, an empty success is not", async () => {
    respond(page, { status: 200, headers: { "content-type": "text/html" } });
    const error = await failure(() => api("/api/sites"));
    expect(error.status).toBe(200);
    expect(error.message).not.toContain("<");
    respond(null, { status: 204 });
    expect(await api("/api/sites/x", undefined, "DELETE")).toBeUndefined();
    respond("", { status: 200 });
    expect(await api("/api/x", {})).toBeUndefined();
  });

  test("a request aborted while its body is read stays an abort", async () => {
    const abort = new DOMException("The operation was aborted.", "AbortError");
    globalThis.fetch = (async () => ({ ok: true, status: 200, headers: new Headers(), text: async () => { throw abort; } })) as unknown as typeof fetch;
    const error = await failure(() => api("/api/sites"));
    expect(error).toBe(abort as unknown as ApiError);
    expect(error).not.toBeInstanceOf(ApiError);
    // A connection that broke while the body was read is the service's failure, with a retry.
    globalThis.fetch = (async () => ({ ok: true, status: 200, headers: new Headers(), text: async () => { throw new TypeError("network error"); } })) as unknown as typeof fetch;
    expect(await failure(() => api("/api/sites"))).toBeInstanceOf(ApiError);
  });

  test("readJson never throws on what a server sent", async () => {
    expect(await readJson(new Response(page))).toBeUndefined();
    expect(await readJson(new Response(""))).toBeUndefined();
    expect(await readJson(new Response("  \n"))).toBeUndefined();
    expect(await readJson(new Response('{"a":1}'))).toEqual({ a: 1 });
    expect(await readJson(new Response("null"))).toBeNull();
  });
});
