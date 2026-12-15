import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import { ControlDatabase, createApiKey } from "@evumi/db";
import type { IngestQueue } from "@evumi/queue";
import { HttpError } from "@evumi/shared";
import { createApp } from "../server";
import { fastPathname } from "../constants";
import type { ServerConfig } from "../types";
import {
  DEFAULT_MAX_JSON_BYTES,
  createJsonBodyParser,
  parseJsonBody,
} from "./json-body";
import { securityHeaders } from "./security-headers";

test("parseJsonBody enforces 256 KiB limit via Content-Length and streaming abort without buffering", async () => {
  // Content-Length rejection stops before touching the body stream.
  let readCalled = false;
  const unreadStream = new ReadableStream<Uint8Array>(
    {
      pull() {
        readCalled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const byHeader = new Request("http://localhost/test", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": String(DEFAULT_MAX_JSON_BYTES + 1),
    },
    body: unreadStream,
  });
  await expect(
    parseJsonBody({ request: byHeader, contentType: "application/json" }),
  ).rejects.toMatchObject({ status: 413, message: "Request body too large" });
  expect(readCalled).toBe(false);
  expect(byHeader.bodyUsed).toBe(false);

  // Streaming body without Content-Length aborts as soon as bytes exceed the cap.
  let chunksProduced = 0;
  let cancelled = false;
  const chunk = new Uint8Array(64 * 1024).fill(97); // 64 KiB of 'a'
  const oversizedStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksProduced++;
      controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  const streamed = new Request("http://localhost/test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: oversizedStream,
  });
  await expect(
    parseJsonBody({ request: streamed, contentType: "application/json" }),
  ).rejects.toMatchObject({ status: 413, message: "Request body too large" });
  expect(cancelled).toBe(true);
  // 4 chunks = 256 KiB, 5th chunk tips over 256 KiB and aborts immediately (never buffers 512 MiB).
  expect(chunksProduced).toBeLessThanOrEqual(6);

  // Configurable maxBytes works cleanly.
  const tiny = createJsonBodyParser({ maxBytes: 16 });
  await expect(
    tiny({
      request: new Request("http://localhost/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: "0123456789abcdef" }),
      }),
      contentType: "application/json",
    }),
  ).rejects.toBeInstanceOf(HttpError);

  // Malformed JSON preserves exact 400 "Invalid request".
  await expect(
    parseJsonBody({
      request: new Request("http://localhost/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not-json",
      }),
      contentType: "application/json",
    }),
  ).rejects.toMatchObject({ status: 400, message: "Invalid request" });

  // Non-JSON content types with bodies are rejected immediately with 415 WITHOUT reading request.body.
  for (const ct of [
    "text/plain",
    "multipart/form-data; boundary=abc",
    "application/octet-stream",
    "application/x-www-form-urlencoded",
  ]) {
    let bodyRead = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull() {
          bodyRead = true;
        },
      },
      { highWaterMark: 0 },
    );
    const req = new Request("http://localhost/test", {
      method: "POST",
      headers: {
        "content-type": ct,
        "content-length": String(512 * 1024 * 1024),
      },
      body: stream,
    });
    await expect(
      parseJsonBody({ request: req, contentType: ct }),
    ).rejects.toMatchObject({ status: 415, message: "Unsupported Media Type" });
    expect(bodyRead).toBe(false);
    expect(req.bodyUsed).toBe(false);
  }

  // Falsy and primitive top-level JSON values return 400 cleanly (never fall through to 500).
  for (const falsy of ["null", "false", "0", '""']) {
    await expect(
      parseJsonBody({
        request: new Request("http://localhost/test", {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: falsy,
        }),
        contentType: "application/json; charset=utf-8",
      }),
    ).rejects.toMatchObject({ status: 400, message: "Invalid request" });
  }

  // Case-insensitive Content-Type with charset parameter parses normally.
  expect(
    await parseJsonBody({
      request: new Request("http://localhost/test", {
        method: "POST",
        headers: { "content-type": "Application/JSON; charset=UTF-8" },
        body: '{"ok":true}',
      }),
      contentType: "Application/JSON; charset=UTF-8",
    }),
  ).toEqual({ ok: true });

  // Bounded form-urlencoded parser rejects >256 KiB before buffering and parses valid forms.
  const formParser = createJsonBodyParser({ allowFormUrlEncoded: true });
  let formRead = false;
  const formReq = new Request("http://localhost/test", {
    method: "PUT",
    headers: {
      "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
      "content-length": String(DEFAULT_MAX_JSON_BYTES + 1),
    },
    body: new ReadableStream<Uint8Array>(
      {
        pull() {
          formRead = true;
        },
      },
      { highWaterMark: 0 },
    ),
  });
  await expect(
    formParser({
      request: formReq,
      contentType: "application/x-www-form-urlencoded;charset=UTF-8",
    }),
  ).rejects.toMatchObject({ status: 413, message: "Request body too large" });
  expect(formRead).toBe(false);
  expect(
    await formParser({
      request: new Request("http://localhost/test", {
        method: "PUT",
        body: new URLSearchParams({ site_id: "example.test", name: "Partner" }),
      }),
    }),
  ).toEqual({ site_id: "example.test", name: "Partner" });
});

test("securityHeaders sets baseline headers, enables HSTS only on HTTPS, and respects existing X-Frame-Options", async () => {
  const build = (appUrl: string) =>
    new Elysia()
      .use(securityHeaders(appUrl))
      .get("/default", () => ({ ok: true }))
      .get("/custom-frame", () =>
        new Response("ok", { headers: { "x-frame-options": "DENY" } }),
      );

  const httpApp = build("http://localhost:8787");
  const httpRes = await httpApp.handle(new Request("http://localhost:8787/default"));
  expect(httpRes.headers.get("x-content-type-options")).toBe("nosniff");
  expect(httpRes.headers.get("referrer-policy")).toBe(
    "strict-origin-when-cross-origin",
  );
    expect(httpRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  expect(httpRes.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
  expect(httpRes.headers.get("strict-transport-security")).toBeNull();

  const customFrame = await httpApp.handle(
    new Request("http://localhost:8787/custom-frame"),
  );
  expect(customFrame.headers.get("x-frame-options")).toBe("DENY");

  const httpsApp = build("https://analytics.example.test");
  const httpsRes = await httpsApp.handle(
    new Request("https://analytics.example.test/default"),
  );
  expect(httpsRes.headers.get("strict-transport-security")).toBe(
    "max-age=31536000; includeSubDomains",
  );
});

test("mounted app rejects >256 KiB JSON with 413 on JSON routes, admin, and Sites API, and attaches security headers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-security-test-"));
  const db = new ControlDatabase(":memory:");
  const queue = {
    async enqueue() {},
    async status() {
      return { wait: 0, active: 0, delayed: 0, failed: 0, pending: 0, headId: null, headState: null, paused: false };
    },
    async health() {},
  } as unknown as IngestQueue;
  const config: ServerConfig = {
    appUrl: "https://stats.example.test",
    port: 8787,
    sqlitePath: ":memory:",
    redisUrl: "redis://localhost:6379",
    analyticsUrl: "http://127.0.0.1:9",
    analyticsPort: 9,
    dataDir: dir,
    importsDir: dir,
    authSecret: "s".repeat(64),
    internalSecret: "i".repeat(64),
    trustProxy: false,
    allowSignup: true,
  };
  const app = createApp({
    config,
    db,
    queue,
  });
  try {
    // Sign up an owner and promote to instance admin so admin + session routes execute body parsing.
    const signup = await app.handle(
      new Request(`${config.appUrl}/api/auth/sign-up/email`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: config.appUrl,
        },
        body: JSON.stringify({
          name: "Owner",
          email: "owner@example.test",
          password: crypto.randomUUID(),
        }),
      }),
    );
    expect(signup.status).toBe(200);
    const { user } = (await signup.json()) as { user: { id: string } };
    const cookie = signup.headers
      .getSetCookie()
      .map((v) => v.split(";")[0])
      .join("; ");
    const team = db.createTeam(user.id, "Security Team");
    db.sqlite
      .query("INSERT INTO instance_admins VALUES (?, ?)")
      .run(user.id, Date.now());
    const { token } = createApiKey(db, user.id, team.id, {
      name: "Sites Key",
      kind: "sites",
      siteIds: null,
    });

    const oversized = JSON.stringify({
      padding: "x".repeat(DEFAULT_MAX_JSON_BYTES + 1024),
    });

    // 1. Standard JSON route (/api/sites)
    const sitesRes = await app.handle(
      new Request(`${config.appUrl}/api/sites`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: config.appUrl,
          cookie,
        },
        body: oversized,
      }),
    );
    expect(sitesRes.status).toBe(413);
    expect(await sitesRes.json()).toEqual({ error: "Request body too large" });

    // 2. Admin JSON route (/api/admin/email)
    const adminRes = await app.handle(
      new Request(`${config.appUrl}/api/admin/email`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          origin: config.appUrl,
          cookie,
        },
        body: oversized,
      }),
    );
    expect(adminRes.status).toBe(413);

    // 3. Sites API route (/api/v1/sites)
    const sitesApiRes = await app.handle(
      new Request(`${config.appUrl}/api/v1/sites`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: oversized,
      }),
    );
    expect(sitesApiRes.status).toBe(413);

    // 3b. Oversized text/plain & form-urlencoded DoS bypass rejected pre-buffering (415 / 413),
    // and falsy JSON primitives return 400 (never 500)!
    const textPlainDos = await app.handle(
      new Request(`${config.appUrl}/api/sites`, {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          "content-length": String(512 * 1024 * 1024),
          origin: config.appUrl,
          cookie,
        },
        body: "x".repeat(1024),
      }),
    );
    expect(textPlainDos.status).toBe(415);

    const sitesApiFormDos = await app.handle(
      new Request(`${config.appUrl}/api/v1/sites`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: `Bearer ${token}`,
        },
        body: `domain=${"a".repeat(DEFAULT_MAX_JSON_BYTES + 1024)}`,
      }),
    );
    expect(sitesApiFormDos.status).toBe(413);

    for (const falsy of ["null", "false", "0", '""']) {
      const res = await app.handle(
        new Request(`${config.appUrl}/api/sites`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: config.appUrl,
            cookie,
          },
          body: falsy,
        }),
      );
      expect(res.status).toBe(400);
    }

    // 4. Security headers on health & event endpoints (without breaking event CORS)
    const health = await app.handle(
      new Request(`${config.appUrl}/health/live`),
    );
    expect(health.status).toBe(200);
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");
    expect(health.headers.get("referrer-policy")).toBe(
      "strict-origin-when-cross-origin",
    );
    expect(health.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(health.headers.get("strict-transport-security")).toBe(
      "max-age=31536000; includeSubDomains",
    );

    const eventRes = await app.handle(
      new Request(`${config.appUrl}/api/event`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({
          n: "pageview",
          d: "unknown.example.test",
          u: "https://unknown.example.test/",
        }),
      }),
    );
    expect(eventRes.status).toBe(202);
    expect(eventRes.headers.get("access-control-allow-origin")).toBe("*");
    expect(eventRes.headers.get("access-control-allow-credentials")).toBeNull();
    expect(eventRes.headers.get("x-content-type-options")).toBe("nosniff");

    // 5. Empty-body POST under Elysia AOT still enforces Content-Type (415) & invalid empty JSON (400).
    const emptyTextPlain = await app.handle(
      new Request(`${config.appUrl}/api/sites`, {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          "content-length": "0",
          origin: config.appUrl,
          cookie,
        },
      }),
    );
    expect(emptyTextPlain.status).toBe(415);

    const emptyJson = await app.handle(
      new Request(`${config.appUrl}/api/sites`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": "0",
          origin: config.appUrl,
          cookie,
        },
      }),
    );
    expect(emptyJson.status).toBe(400);

    // 6. CORS path traversal (/api/auth/.well-known/../get-session) must NEVER bypass Origin check.
    for (const badPath of [
      "/api/auth/.well-known/../get-session",
      "/api/auth/.well-known/%2e%2e/get-session",
    ]) {
      const res = await app.handle(
        new Request(`${config.appUrl}${badPath}`, {
          method: "GET",
          headers: { origin: "https://evil.example.test" },
        }),
      );
      expect(res.status).toBe(403);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }

    // 7. Real app.listen(0) under Elysia AOT (systemRouter: false) must route OPTIONS preflight through corsPolicy + securityHeaders (never bare Bun 405).
    app.listen({ hostname: "127.0.0.1", port: 0 });
    try {
      const port = app.server!.port;
      for (const path of ["/api/sites", "/api/mcp", "/.well-known/oauth-protected-resource"]) {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, {
          method: "OPTIONS",
          headers: {
            origin: config.appUrl,
            "access-control-request-method": "GET",
          },
        });
        expect(res.status).toBe(204);
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        expect(res.headers.get("access-control-allow-origin")).toBeTruthy();
      }
    } finally {
      await app.stop(true);
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fastPathname matches WHATWG URL pathname on traversal, encoded dots, query/hash, backslash, and IPv6 edge cases", () => {
  const cases = [
    "http://localhost:8787/api/event?foo=1",
    "https://stats.example.test/api/auth/.well-known/../get-session",
    "https://stats.example.test/api/auth/.well-known/%2e%2e/get-session",
    "https://stats.example.test/api/auth/.well-known/%2E%2E/get-session",
    "http://example.com?x=/api/event",
    "http://example.com#x=/e",
    "http://example.com\\api\\sites",
    "http://[::1]:3000/api/sites?a=1",
    "http://user:pass@example.com/api/sites",
    "HTTP://example.com/api/sites",
    "/page?next=https://evil.com/api/event",
    "/api/auth/.well-known/../get-session",
    "//example.com/api/sites",
    "http://example.com",
  ];
  for (const input of cases) {
    expect(fastPathname(input)).toBe(new URL(input, "http://localhost").pathname);
  }
});
