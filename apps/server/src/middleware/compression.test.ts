import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { Elysia } from "elysia";
import { compression, negotiateEncoding, variantEtag } from "./compression";
import { assetsModule } from "../module/assets";
import { intakeLog } from "../module/ingest";
import { webModule } from "../module/web";
import { corsPolicy } from "./cors";
import { nextNotificationOccurrence } from "../services/notification-schedule";

describe("HTTP response compression middleware", () => {
  test("negotiateEncoding respects q-values, preference order, and q=0 exclusions", () => {
    expect(negotiateEncoding("gzip, deflate, br, zstd")).toBe("zstd");
    expect(negotiateEncoding("gzip, deflate, br")).toBe("br");
    expect(negotiateEncoding("gzip, deflate")).toBe("gzip");
    expect(negotiateEncoding("br;q=0, gzip;q=1")).toBe("gzip");
    expect(negotiateEncoding("zstd;q=0.5, br;q=0.9")).toBe("br");
    expect(negotiateEncoding("br, gzip", ["gzip"])).toBe("gzip");
    expect(negotiateEncoding("identity")).toBeNull();
    expect(negotiateEncoding(null)).toBeNull();
  });

  test("compresses large JSON with zstd/br/gzip, emits Vary even on identity, and skips SSE and tiny bodies", async () => {
    const payload = { rows: Array.from({ length: 120 }, (_, i) => ({ name: `/page-${i}`, visitors: 1000 + i })) };
    const app = new Elysia()
      .use(compression())
      .get("/json", () => payload)
      .get("/tiny", () => ({ ok: true }))
      .get("/sse", () => new Response("data: " + "x".repeat(2048) + "\n\n", { headers: { "content-type": "text/event-stream" } }));

    // zstd
    const zstdRes = await app.handle(new Request("http://localhost/json", { headers: { "accept-encoding": "gzip, br, zstd" } }));
    expect(zstdRes.status).toBe(200);
    expect(zstdRes.headers.get("content-encoding")).toBe("zstd");
    expect(zstdRes.headers.get("vary")).toContain("Accept-Encoding");
    const zstdRaw = new Uint8Array(await zstdRes.arrayBuffer());
    expect(JSON.parse(Buffer.from(Bun.zstdDecompressSync(zstdRaw)).toString("utf8"))).toEqual(payload);

    // br
    const brRes = await app.handle(new Request("http://localhost/json", { headers: { "accept-encoding": "gzip, br" } }));
    expect(brRes.headers.get("content-encoding")).toBe("br");
    const brRaw = new Uint8Array(await brRes.arrayBuffer());
    expect(JSON.parse(brotliDecompressSync(brRaw).toString("utf8"))).toEqual(payload);

    // gzip
    const gzRes = await app.handle(new Request("http://localhost/json", { headers: { "accept-encoding": "gzip" } }));
    expect(gzRes.headers.get("content-encoding")).toBe("gzip");
    const gzRaw = new Uint8Array(await gzRes.arrayBuffer());
    expect(JSON.parse(Buffer.from(Bun.gunzipSync(gzRaw)).toString("utf8"))).toEqual(payload);

    // Large identity JSON (no Accept-Encoding or identity) MUST still carry Vary: Accept-Encoding!
    for (const headers of [undefined, { "accept-encoding": "identity" }] as const) {
      const idRes = await app.handle(new Request("http://localhost/json", headers ? { headers } : undefined));
      expect(idRes.status).toBe(200);
      expect(idRes.headers.get("content-encoding")).toBeNull();
      expect(idRes.headers.get("vary")).toContain("Accept-Encoding");
      expect(await idRes.json()).toEqual(payload);
    }

    // tiny skipped
    const tinyRes = await app.handle(new Request("http://localhost/tiny", { headers: { "accept-encoding": "gzip, br, zstd" } }));
    expect(tinyRes.headers.get("content-encoding")).toBeNull();
    expect(await tinyRes.json()).toEqual({ ok: true });

    // SSE never buffered/compressed
    const sseRes = await app.handle(new Request("http://localhost/sse", { headers: { "accept-encoding": "gzip, br, zstd" } }));
    expect(sseRes.headers.get("content-encoding")).toBeNull();
  });

  test("over a real server: HEAD reports the GET length, downloads keep theirs, and every compressible file varies", async () => {
    const dist = await mkdtemp(join(tmpdir(), "evumi-http-"));
    const cache = await mkdtemp(join(tmpdir(), "evumi-http-cache-"));
    const css = "a{color:red}".repeat(400);
    await mkdir(join(dist, "assets"));
    await writeFile(join(dist, "site.webmanifest"), JSON.stringify({ name: "Evumi" }));
    await writeFile(join(dist, "plain.css"), css);
    await mkdir(join(cache, "assets"));
    await writeFile(join(cache, "assets", "old.css"), css);
    const payload = { rows: "x".repeat(4000) }, csv = "a,b\n".repeat(1000);
    const app = new Elysia()
      .use(compression())
      .get("/json", () => payload)
      .get("/export", () => new Response(csv, { headers: { "content-type": "text/csv", "content-disposition": 'attachment; filename="x.csv"', "content-length": String(csv.length) } }))
      .use(await webModule({ distDirectory: dist, cacheDirectory: cache }))
      .listen({ port: 0, hostname: "127.0.0.1" });
    const get = (path: string, init: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${app.server!.port}${path}`, { ...init, headers: { "accept-encoding": "gzip", ...(init.headers as Record<string, string>) } });
    try {
      const head = await get("/json", { method: "HEAD" });
      expect(head.headers.get("content-length")).toBe(String(JSON.stringify(payload).length));

      const download = await get("/export");
      expect(download.headers.get("content-encoding")).toBeNull();
      expect(download.headers.get("content-length")).toBe(String(csv.length));
      expect(await download.text()).toBe(csv);

      const tiny = await get("/site.webmanifest");
      expect(tiny.headers.get("content-encoding")).toBeNull();
      expect(tiny.headers.get("vary")).toContain("Accept-Encoding");
      expect(await tiny.json()).toEqual({ name: "Evumi" });

      const plain = await get("/plain.css", { headers: { "accept-encoding": "identity" } });
      expect(plain.headers.get("content-length")).toBe(String(css.length));
      expect(await plain.text()).toBe(css);
      const unchanged = await get("/plain.css", { headers: { "if-none-match": plain.headers.get("etag")! } });
      expect(unchanged.status).toBe(304);
      expect(unchanged.headers.get("vary")).toContain("Accept-Encoding");

      for (const path of ["/plain.css", "/assets/old.css"]) {
        const encoded = await get(path);
        expect(encoded.headers.get("content-encoding")).toBe("gzip");
        expect(await encoded.text()).toBe(css);
        const part = await get(path, { headers: { range: "bytes=0-9" } });
        expect(part.status).toBe(206);
        expect(part.headers.get("vary")).toContain("Accept-Encoding");
        expect(await part.text()).toBe(css.slice(0, 10));
      }
    } finally {
      await app.stop(true);
      await rm(dist, { recursive: true, force: true });
      await rm(cache, { recursive: true, force: true });
    }
  });

  test("preserves streaming SSR HTML ReadableStream without blocking until stream close", async () => {
    let finishStream!: () => void;
    const app = new Elysia()
      .use(compression())
      .get("/ssr", () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("<!doctype html><html><body><p>first-chunk</p>"));
            finishStream = () => {
              controller.enqueue(new TextEncoder().encode("<p>second-chunk</p></body></html>"));
              controller.close();
            };
          },
        });
        return new Response(stream, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      });

    // Must return immediately while upstream stream is still open!
    const res = await app.handle(new Request("http://localhost/ssr", { headers: { "accept-encoding": "gzip" } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.headers.get("vary")).toContain("Accept-Encoding");

    const reader = res.body!.getReader();
    // First compressed chunk must arrive BEFORE finishStream() closes the upstream stream!
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value!.byteLength).toBeGreaterThan(0);

    const chunks: Uint8Array[] = [first.value!];
    finishStream();
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value!);
    }
    const decompressed = Buffer.from(Bun.gunzipSync(Buffer.concat(chunks))).toString("utf8");
    expect(decompressed).toBe("<!doctype html><html><body><p>first-chunk</p><p>second-chunk</p></body></html>");
  });

  test("never compresses 206 Partial Content, Content-Range, Range requests, or Cache-Control: no-transform", async () => {
    const slice = "A".repeat(2000);
    const app = new Elysia()
      .use(compression())
      .get("/range", () =>
        new Response(slice, {
          status: 206,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "content-range": "bytes 0-1999/5000",
          },
        }),
      )
      .get("/full", () => ({ text: "B".repeat(4000) }))
      .get("/no-transform", () =>
        new Response(JSON.stringify({ text: "C".repeat(4000) }), {
          headers: {
            "content-type": "application/json",
            "cache-control": "public, max-age=60, no-transform",
          },
        }),
      );

    // 206 Content-Range must remain untouched and 2000 bytes long.
    const rangeRes = await app.handle(
      new Request("http://localhost/range", {
        headers: { "accept-encoding": "gzip", range: "bytes=0-1999" },
      }),
    );
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-encoding")).toBeNull();
    expect(rangeRes.headers.get("content-range")).toBe("bytes 0-1999/5000");
    expect((await rangeRes.text()).length).toBe(2000);

    // Even a 206 without a Range request header must not be compressed.
    const rangeNoReqHeader = await app.handle(
      new Request("http://localhost/range", { headers: { "accept-encoding": "gzip" } }),
    );
    expect(rangeNoReqHeader.status).toBe(206);
    expect(rangeNoReqHeader.headers.get("content-encoding")).toBeNull();
    expect((await rangeNoReqHeader.text()).length).toBe(2000);

    // Request carrying Range header must not be encoded.
    const fullWithRange = await app.handle(
      new Request("http://localhost/full", { headers: { "accept-encoding": "gzip", range: "bytes=0-100" } }),
    );
    expect(fullWithRange.headers.get("content-encoding")).toBeNull();

    // Cache-Control: no-transform must not be compressed.
    const ntRes = await app.handle(
      new Request("http://localhost/no-transform", { headers: { "accept-encoding": "gzip, br, zstd" } }),
    );
    expect(ntRes.status).toBe(200);
    expect(ntRes.headers.get("content-encoding")).toBeNull();
    expect((await ntRes.json()).text.length).toBe(4000);
  });

  test("emits valid variant-specific ETags and honors 304 per encoding in compression, assets, and webModule", async () => {
    expect(variantEtag('"abc"', null)).toBe('"abc"');
    expect(variantEtag('"abc"', "gzip")).toBe('"abc-gzip"');
    expect(variantEtag('W/"abc"', "br")).toBe('W/"abc-br"');

    // 1. Dynamic compression variant ETags + 304
    const body = JSON.stringify({ data: "z".repeat(3000) });
    const dynApp = new Elysia()
      .use(compression())
      .get("/etag", () => new Response(body, { headers: { "content-type": "application/json", etag: '"v1"' } }));

    const gz1 = await dynApp.handle(new Request("http://localhost/etag", { headers: { "accept-encoding": "gzip" } }));
    expect(gz1.status).toBe(200);
    expect(gz1.headers.get("content-encoding")).toBe("gzip");
    expect(gz1.headers.get("etag")).toBe('"v1-gzip"');
    expect(gz1.headers.get("vary")).toContain("Accept-Encoding");

    // Matching variant ETag -> 304
    const gz304 = await dynApp.handle(
      new Request("http://localhost/etag", { headers: { "accept-encoding": "gzip", "if-none-match": '"v1-gzip"' } }),
    );
    expect(gz304.status).toBe(304);
    expect(gz304.headers.get("etag")).toBe('"v1-gzip"');

    // Identity ETag sent with gzip Accept-Encoding must NOT falsely 304 across variants!
    const mismatch = await dynApp.handle(
      new Request("http://localhost/etag", { headers: { "accept-encoding": "gzip", "if-none-match": '"v1"' } }),
    );
    expect(mismatch.status).toBe(200);
    expect(mismatch.headers.get("etag")).toBe('"v1-gzip"');

    // Identity ETag sent with identity Accept-Encoding -> 304 with identity ETag + Vary
    const id304 = await dynApp.handle(
      new Request("http://localhost/etag", { headers: { "if-none-match": '"v1"' } }),
    );
    expect(id304.status).toBe(304);
    expect(id304.headers.get("etag")).toBe('"v1"');
    expect(id304.headers.get("vary")).toContain("Accept-Encoding");

    // 2. webModule: negotiates ONLY available sidecars (e.g. only .gz exists when client sends br, gzip) + variant ETag 304
    const dir = await mkdtemp(join(tmpdir(), "evumi-web-sidecar-"));
    try {
      const assetsDir = join(dir, "assets");
      await mkdir(assetsDir, { recursive: true });
      const jsBody = "export const payload = " + JSON.stringify("hello ".repeat(400)) + ";";
      const rawBuf = Buffer.from(jsBody, "utf8");
      await writeFile(join(assetsDir, "app-123.js"), rawBuf);
      // Intentionally create ONLY .gz (no .br) to verify sidecar negotiation falls back to available .gz!
      await writeFile(join(assetsDir, "app-123.js.gz"), Bun.gzipSync(rawBuf, { level: 9 }));

      const web = await webModule({ distDirectory: dir });
      const resGz = await web.handle(
        new Request("http://localhost/assets/app-123.js", { headers: { "accept-encoding": "br, gzip" } }),
      );
      expect(resGz.status).toBe(200);
      expect(resGz.headers.get("content-encoding")).toBe("gzip");
      expect(resGz.headers.get("vary")).toContain("Accept-Encoding");
      const gzEtag = resGz.headers.get("etag")!;
      expect(gzEtag).toMatch(/^"[^"]+-gzip"$/);
      expect(Buffer.from(Bun.gunzipSync(new Uint8Array(await resGz.arrayBuffer()))).toString("utf8")).toBe(jsBody);

      // Variant 304 on .gz ETag
      const res304 = await web.handle(
        new Request("http://localhost/assets/app-123.js", {
          headers: { "accept-encoding": "br, gzip", "if-none-match": gzEtag },
        }),
      );
      expect(res304.status).toBe(304);
      expect(res304.headers.get("etag")).toBe(gzEtag);

      // Identity request gets distinct ETag (without -gzip) and still carries Vary: Accept-Encoding
      const resId = await web.handle(new Request("http://localhost/assets/app-123.js"));
      expect(resId.status).toBe(200);
      expect(resId.headers.get("content-encoding")).toBeNull();
      expect(resId.headers.get("vary")).toContain("Accept-Encoding");
      expect(resId.headers.get("etag")).not.toBe(gzEtag);

      // 3. assetsModule: variant ETags differ between br, gzip, and identity and support 304
      const scriptPath = join(dir, "script.js");
      await writeFile(scriptPath, jsBody);
      const assets = assetsModule({ customScriptPath: "", resolveFiles: () => [scriptPath] });
      const sBr = await assets.handle(new Request("http://localhost/js/script.js", { headers: { "accept-encoding": "br, gzip" } }));
      const sGz = await assets.handle(new Request("http://localhost/js/script.js", { headers: { "accept-encoding": "gzip" } }));
      const sId = await assets.handle(new Request("http://localhost/js/script.js"));
      expect(sBr.headers.get("content-encoding")).toBe("br");
      expect(sGz.headers.get("content-encoding")).toBe("gzip");
      expect(sId.headers.get("content-encoding")).toBeNull();
      expect(new Set([sBr.headers.get("etag"), sGz.headers.get("etag"), sId.headers.get("etag")]).size).toBe(3);
      const sBr304 = await assets.handle(
        new Request("http://localhost/js/script.js", {
          headers: { "accept-encoding": "br, gzip", "if-none-match": sBr.headers.get("etag")! },
        }),
      );
      expect(sBr304.status).toBe(304);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("merges CORS Vary: Origin with Accept-Encoding on Response path and preserves multi-value Set-Cookie arrays on compressed non-Response bodies", async () => {
    const largePayload = { items: Array.from({ length: 120 }, (_, i) => ({ id: i, label: `row-${i}` })) };
    const app = new Elysia()
      .use(corsPolicy("https://app.example.test"))
      .use(compression())
      .get("/api/resp", () =>
        new Response(JSON.stringify(largePayload), {
          headers: { "content-type": "application/json; charset=utf-8" },
        }),
      )
      .get("/api/obj-cookies", ({ set }) => {
        (set.headers as Record<string, string | string[]>)["set-cookie"] = [
          "evumi_session=abc; Path=/; HttpOnly",
          "evumi_locale=en; Path=/; SameSite=Lax",
        ];
        return largePayload;
      });

    // 1. Response path + CORS Origin -> Vary MUST include BOTH Origin and Accept-Encoding (compressed & identity)
    const respGzip = await app.handle(
      new Request("https://app.example.test/api/resp", {
        headers: { origin: "https://app.example.test", "accept-encoding": "gzip" },
      }),
    );
    expect(respGzip.status).toBe(200);
    expect(respGzip.headers.get("content-encoding")).toBe("gzip");
    expect(respGzip.headers.get("access-control-allow-origin")).toBe("https://app.example.test");
    const varyGzip = (respGzip.headers.get("vary") ?? "").split(",").map((s) => s.trim().toLowerCase());
    expect(varyGzip).toContain("origin");
    expect(varyGzip).toContain("accept-encoding");

    const respIdentity = await app.handle(
      new Request("https://app.example.test/api/resp", {
        headers: { origin: "https://app.example.test" },
      }),
    );
    expect(respIdentity.status).toBe(200);
    expect(respIdentity.headers.get("content-encoding")).toBeNull();
    const varyId = (respIdentity.headers.get("vary") ?? "").split(",").map((s) => s.trim().toLowerCase());
    expect(varyId).toContain("origin");
    expect(varyId).toContain("accept-encoding");

    // 2. Non-Response compressed object + Set-Cookie array -> exact 2 distinct Set-Cookie headers, never comma-joined or duplicated
    const objGzip = await app.handle(
      new Request("https://app.example.test/api/obj-cookies", {
        headers: { origin: "https://app.example.test", "accept-encoding": "gzip" },
      }),
    );
    expect(objGzip.status).toBe(200);
    expect(objGzip.headers.get("content-encoding")).toBe("gzip");
    expect(objGzip.headers.getSetCookie()).toEqual([
      "evumi_session=abc; Path=/; HttpOnly",
      "evumi_locale=en; Path=/; SameSite=Lax",
    ]);
    const varyObj = (objGzip.headers.get("vary") ?? "").split(",").map((s) => s.trim().toLowerCase());
    expect(varyObj).toContain("origin");
    expect(varyObj).toContain("accept-encoding");
    expect(JSON.parse(Buffer.from(Bun.gunzipSync(new Uint8Array(await objGzip.arrayBuffer()))).toString("utf8"))).toEqual(largePayload);
  });
});

describe("intakeLog INTAKE_DIAGNOSTICS filtering", () => {
  test("INTAKE_DIAGNOSTICS=errors suppresses 202 enqueued events while keeping drops and errors", () => {
    const prev = process.env.INTAKE_DIAGNOSTICS;
    const origLog = console.log;
    const lines: string[] = [];
    console.log = (line: unknown) => { lines.push(String(line)); };
    const req = new Request("https://app.example.test/api/event", { method: "POST" });
    try {
      process.env.INTAKE_DIAGNOSTICS = "errors";
      intakeLog(req, performance.now(), { status: 202, outcome: "enqueued", name: "pageview", receipts: ["r1"] });
      intakeLog(req, performance.now(), { status: 202, outcome: "bot", name: "pageview" });
      intakeLog(req, performance.now(), { status: 400, outcome: "invalid" });
      expect(lines.map((l) => JSON.parse(l).outcome)).toEqual(["bot", "invalid"]);

      lines.length = 0;
      process.env.INTAKE_DIAGNOSTICS = "false";
      intakeLog(req, performance.now(), { status: 500, outcome: "error" });
      expect(lines).toEqual([]);

      lines.length = 0;
      process.env.INTAKE_DIAGNOSTICS = "true";
      intakeLog(req, performance.now(), { status: 202, outcome: "enqueued", name: "pageview", receipts: ["r2"] });
      expect(lines.map((l) => JSON.parse(l).outcome)).toEqual(["enqueued"]);
    } finally {
      console.log = origLog;
      if (prev === undefined) delete process.env.INTAKE_DIAGNOSTICS;
      else process.env.INTAKE_DIAGNOSTICS = prev;
    }
  });
});

describe("O(1) notification schedule DST parity", () => {
  test("handles normal days, spring-forward gaps, and fall-back repeated hours identically", () => {
    const baseConfig = {
      kind: "daily" as const,
      siteIds: ["s1"],
      timezone: "America/New_York",
      hour: 2,
      minute: 30,
      format: "overview" as const,
      metrics: ["visitors"] as const,
    } as unknown as Parameters<typeof nextNotificationOccurrence>[0];

    // Spring forward 2026-03-08 in America/New_York: 02:00 jumps to 03:00 EDT (UTC-4).
    // 02:30 does not exist -> must advance to 03:00 EDT (2026-03-08T07:00:00Z).
    const beforeSpring = Date.UTC(2026, 2, 8, 5, 0, 0); // 00:00 EST
    expect(nextNotificationOccurrence(baseConfig, beforeSpring)).toBe(Date.UTC(2026, 2, 8, 7, 0, 0));

    // Fall back 2026-11-01 in America/New_York: 01:30 occurs twice (05:30Z EDT and 06:30Z EST).
    // Must pick the FIRST occurrence (05:30Z EDT).
    const fallConfig = { ...baseConfig, hour: 1, minute: 30 } as unknown as Parameters<typeof nextNotificationOccurrence>[0];
    const beforeFall = Date.UTC(2026, 10, 1, 4, 0, 0); // 00:00 EDT
    expect(nextNotificationOccurrence(fallConfig, beforeFall)).toBe(Date.UTC(2026, 10, 1, 5, 30, 0));

    // After first occurrence of 01:30 EDT, next occurrence is the FOLLOWING day (2026-11-02 01:30 EST = 06:30Z), NOT the repeated hour.
    expect(nextNotificationOccurrence(fallConfig, Date.UTC(2026, 10, 1, 5, 30, 0))).toBe(Date.UTC(2026, 10, 2, 6, 30, 0));
  });
});
