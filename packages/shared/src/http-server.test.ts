import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SERVER_IDLE_TIMEOUT_SECONDS,
  MAX_SERVER_IDLE_TIMEOUT_SECONDS,
  isKeepAliveResetError,
  isTransientConnectionError,
  proxyFetchInit,
  proxyResponse,
  serverIdleTimeoutSeconds,
  stripHopByHopHeaders,
  validServerIdleTimeoutSeconds,
} from "./http-server";

describe("http-server helpers", () => {
  test("serverIdleTimeoutSeconds defaults to 120s and enforces Bun's 1..255s bounds", () => {
    expect(DEFAULT_SERVER_IDLE_TIMEOUT_SECONDS).toBe(120);
    expect(MAX_SERVER_IDLE_TIMEOUT_SECONDS).toBe(255);
    expect(serverIdleTimeoutSeconds({})).toBe(120);
    expect(serverIdleTimeoutSeconds({ HTTP_IDLE_TIMEOUT_SECONDS: "" })).toBe(120);
    expect(serverIdleTimeoutSeconds({ HTTP_IDLE_TIMEOUT_SECONDS: "  120  " })).toBe(120);
    expect(serverIdleTimeoutSeconds({ HTTP_IDLE_TIMEOUT_SECONDS: "1" })).toBe(1);
    expect(serverIdleTimeoutSeconds({ HTTP_IDLE_TIMEOUT_SECONDS: "255" })).toBe(255);

    for (const bad of ["0", "256", "-1", "12.5", "120s", "abc"]) {
      expect(() =>
        serverIdleTimeoutSeconds({ HTTP_IDLE_TIMEOUT_SECONDS: bad }),
      ).toThrow("HTTP_IDLE_TIMEOUT_SECONDS must be an integer between 1 and 255");
    }

    expect(validServerIdleTimeoutSeconds(120)).toBe(120);
    for (const bad of [0, 256, -5, 1.5, Number.NaN]) {
      expect(() => validServerIdleTimeoutSeconds(bad)).toThrow(
        "idleTimeout must be an integer between 1 and 255",
      );
    }
  });

  test("stripHopByHopHeaders removes fixed hop-by-hop headers without honoring untrusted Connection targets", () => {
    const headers = new Headers({
      connection: "keep-alive, origin, x-forwarded-for, x-berth-client-ip, x-evumi-client-ip",
      "keep-alive": "timeout=5",
      "proxy-connection": "keep-alive",
      "proxy-authenticate": "Basic",
      "proxy-authorization": "Basic abc",
      "transfer-encoding": "chunked",
      upgrade: "websocket",
      te: "trailers",
      trailer: "x-checksum",
      origin: "https://evil.test",
      "x-forwarded-for": "198.51.100.5",
      "x-berth-client-ip": "203.0.113.8",
      "x-evumi-client-ip": "198.51.100.9",
      "content-type": "application/json",
      "x-request-id": "req-123",
    });
    stripHopByHopHeaders(headers);
    for (const removed of [
      "connection",
      "keep-alive",
      "proxy-connection",
      "proxy-authenticate",
      "proxy-authorization",
      "transfer-encoding",
      "upgrade",
      "te",
      "trailer",
    ]) {
      expect(headers.has(removed)).toBe(false);
    }
    expect(headers.get("origin")).toBe("https://evil.test");
    expect(headers.get("x-forwarded-for")).toBe("198.51.100.5");
    expect(headers.get("x-berth-client-ip")).toBe("203.0.113.8");
    expect(headers.get("x-evumi-client-ip")).toBe("198.51.100.9");
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("x-request-id")).toBe("req-123");
  });

  test("isKeepAliveResetError and isTransientConnectionError distinguish keep-alive resets from connection refused", () => {
    for (const code of ["ECONNRESET", "EPIPE", "ConnectionClosed"]) {
      const direct = Object.assign(new Error("lost"), { code });
      const wrapped = new TypeError("wrapped", { cause: Object.assign(new Error("lost"), { code }) });
      expect(isKeepAliveResetError(direct)).toBe(true);
      expect(isKeepAliveResetError(wrapped)).toBe(true);
      expect(isTransientConnectionError(direct)).toBe(true);
      expect(isTransientConnectionError(wrapped)).toBe(true);
    }
    for (const code of ["ECONNREFUSED", "ConnectionRefused"]) {
      const direct = Object.assign(new Error("refused"), { code });
      const wrapped = new TypeError("wrapped", { cause: Object.assign(new Error("refused"), { code }) });
      expect(isKeepAliveResetError(direct)).toBe(false);
      expect(isKeepAliveResetError(wrapped)).toBe(false);
      expect(isTransientConnectionError(direct)).toBe(true);
      expect(isTransientConnectionError(wrapped)).toBe(true);
    }
    expect(isTransientConnectionError(new DOMException("timed out", "TimeoutError"))).toBe(false);
    expect(isTransientConnectionError(new Error("plain error"))).toBe(false);
    expect(isTransientConnectionError(null)).toBe(false);
  });

  test("proxyFetchInit + proxyResponse preserve gzip responses and strip hop-by-hop headers over Bun.serve", async () => {
    const compressed = Bun.gzipSync(Buffer.from("analytics payload ".repeat(20)));
    const backend = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: DEFAULT_SERVER_IDLE_TIMEOUT_SECONDS,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/gzip") {
          return new Response(compressed, {
            headers: {
              "content-type": "text/plain",
              "content-encoding": "gzip",
              "content-length": String(compressed.byteLength),
              connection: "keep-alive",
              "keep-alive": "timeout=5",
            },
          });
        }
        if (path === "/204") return new Response(null, { status: 204 });
        return new Response("ok", {
          headers: { connection: "keep-alive", "keep-alive": "timeout=5", "x-app": "1" },
        });
      },
    });
    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: DEFAULT_SERVER_IDLE_TIMEOUT_SECONDS,
      async fetch(request) {
        const url = new URL(request.url);
        const upstream = await fetch(
          `http://127.0.0.1:${backend.port}${url.pathname}`,
          proxyFetchInit({ method: request.method, redirect: "manual" }),
        );
        return proxyResponse(request.method, upstream);
      },
    });
    try {
      const gzipRes = await fetch(`http://127.0.0.1:${proxy.port}/gzip`);
      expect(gzipRes.status).toBe(200);
      expect(gzipRes.headers.has("keep-alive")).toBe(false);
      expect(gzipRes.headers.get("content-encoding")).toBe("gzip");
      expect(await gzipRes.text()).toBe("analytics payload ".repeat(20));

      const headRes = await fetch(`http://127.0.0.1:${proxy.port}/ok`, { method: "HEAD" });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("x-app")).toBe("1");
      expect(headRes.headers.has("keep-alive")).toBe(false);
      expect(await headRes.text()).toBe("");

      const emptyRes = await fetch(`http://127.0.0.1:${proxy.port}/204`);
      expect(emptyRes.status).toBe(204);
    } finally {
      proxy.stop(true);
      backend.stop(true);
    }
  });
});
