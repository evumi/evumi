import { Elysia } from "elysia";
import {
  brotliCompressSync,
  constants as zlibConstants,
  createBrotliCompress,
  createGzip,
  createZstdCompress,
} from "node:zlib";

const MIN_COMPRESS_BYTES = 1024;
export const COMPRESSIBLE_RE =
  /^(?:application\/(?:json|javascript|xml|x-ndjson|manifest\+json)|text\/(?!event-stream)|image\/svg\+xml)/i;
/** Downloads keep their exact Content-Length so clients can show progress and detect truncation. */
const isAttachment = (disposition: string | null | undefined) => /^\s*attachment\b/i.test(disposition ?? "");
const NO_TRANSFORM_RE = /(?:^|,)\s*no-transform(?:\s*,|$)/i;

export type SupportedEncoding = "zstd" | "br" | "gzip";

/** Parses `Accept-Encoding` respecting quality factors (`q=0` excludes an encoding). */
export function negotiateEncoding(
  header: string | null,
  allowed: readonly SupportedEncoding[] = ["zstd", "br", "gzip"],
): SupportedEncoding | null {
  if (!header || !allowed.length) return null;
  const parsed = new Map<string, number>();
  for (const part of header.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [rawName, ...params] = trimmed.split(";");
    const name = rawName!.trim().toLowerCase();
    let q = 1;
    for (const p of params) {
      const [k, v] = p.trim().split("=");
      if (k?.trim().toLowerCase() === "q" && v !== undefined) {
        const n = Number(v.trim());
        q = Number.isFinite(n) ? n : 0;
      }
    }
    parsed.set(name, q);
  }
  const wildcard = parsed.get("*");
  let best: SupportedEncoding | null = null;
  let bestQ = 0;
  for (const enc of allowed) {
    const q = parsed.has(enc) ? parsed.get(enc)! : (wildcard ?? 0);
    if (q > bestQ) {
      bestQ = q;
      best = enc;
    }
  }
  return best;
}

export function appendVary(headers: Headers, value: string) {
  const existing = headers.get("vary");
  if (!existing) {
    headers.set("vary", value);
    return;
  }
  const parts = existing.split(",").map((s) => s.trim().toLowerCase());
  if (!parts.includes(value.toLowerCase()) && !parts.includes("*")) {
    headers.set("vary", `${existing}, ${value}`);
  }
}

function appendVaryList(headers: Headers, value: string | string[] | undefined) {
  if (!value) return;
  const items = Array.isArray(value) ? value : [value];
  for (const item of items) {
    for (const token of item.split(",")) {
      const trimmed = token.trim();
      if (trimmed) appendVary(headers, trimmed);
    }
  }
}

type RawSetHeaders = Record<string, string | number | string[] | undefined> | undefined;

function getSetHeader(setHeaders: RawSetHeaders, name: string): string | undefined {
  if (!setHeaders) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(setHeaders)) {
    if (k.toLowerCase() === target && v !== undefined) {
      return Array.isArray(v) ? v.join(", ") : String(v);
    }
  }
  return undefined;
}

function deleteSetHeader(setHeaders: RawSetHeaders, name: string) {
  if (!setHeaders) return;
  const target = name.toLowerCase();
  for (const k of Object.keys(setHeaders)) {
    if (k.toLowerCase() === target) {
      delete setHeaders[k];
    }
  }
}

export function hasNoTransform(cacheControl: string | null | undefined): boolean {
  return Boolean(cacheControl && NO_TRANSFORM_RE.test(cacheControl));
}

/** Derives a representation-specific valid HTTP ETag so distinct encodings never share one strong ETag. */
export function variantEtag(etag: string, encoding: SupportedEncoding | null): string {
  if (!encoding) return etag;
  const trimmed = etag.trim();
  const weak = trimmed.startsWith("W/");
  const quoted = weak ? trimmed.slice(2) : trimmed;
  if (!quoted.startsWith('"') || !quoted.endsWith('"')) return etag;
  const inner = quoted.slice(1, -1);
  return `${weak ? "W/" : ""}"${inner}-${encoding}"`;
}

/** RFC 9110 §13.1.2 weak ETag comparison for `If-None-Match`. */
export function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  if (ifNoneMatch.trim() === "*") return true;
  const target = etag.trim().replace(/^W\//, "");
  return ifNoneMatch
    .split(",")
    .some((tag) => tag.trim().replace(/^W\//, "") === target);
}

function toBodyBytes(input: Uint8Array): Uint8Array<ArrayBuffer> {
  if (input.buffer instanceof ArrayBuffer) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  return copy;
}

function compressBuffer(raw: Uint8Array<ArrayBuffer>, encoding: SupportedEncoding): Uint8Array<ArrayBuffer> {
  if (encoding === "zstd") {
    return toBodyBytes(Bun.zstdCompressSync(raw));
  }
  if (encoding === "br") {
    return toBodyBytes(
      brotliCompressSync(raw, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
      }),
    );
  }
  return toBodyBytes(Bun.gzipSync(raw, { level: 6 }));
}

/**
 * True streaming compression with per-chunk flush so SSR HTML / streaming responses
 * deliver their first chunk immediately without blocking until upstream stream close.
 */
function compressStream(
  source: ReadableStream<Uint8Array>,
  encoding: SupportedEncoding,
): ReadableStream<Uint8Array> {
  const compressor =
    encoding === "zstd"
      ? createZstdCompress()
      : encoding === "br"
        ? createBrotliCompress({ params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } })
        : createGzip({ level: 6 });
  const flushFlag =
    encoding === "zstd"
      ? zlibConstants.ZSTD_e_flush
      : encoding === "br"
        ? zlibConstants.BROTLI_OPERATION_FLUSH
        : zlibConstants.Z_SYNC_FLUSH;
  const reader = source.getReader();
  let ended = false;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      compressor.on("data", (chunk: Buffer | Uint8Array) => {
        if (ended) return;
        controller.enqueue(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
      });
      compressor.on("end", () => {
        if (ended) return;
        ended = true;
        controller.close();
      });
      compressor.on("error", (err) => {
        if (ended) return;
        ended = true;
        controller.error(err);
      });
    },
    async pull() {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            compressor.end();
            return;
          }
          if (value && value.byteLength > 0) {
            await new Promise<void>((resolve, reject) => {
              compressor.write(value, (err) => {
                if (err) return reject(err);
                compressor.flush(flushFlag, () => resolve());
              });
            });
            return;
          }
        }
      } catch (err) {
        ended = true;
        compressor.destroy();
        throw err;
      }
    },
    async cancel(reason) {
      ended = true;
      compressor.destroy();
      await reader.cancel(reason).catch(() => {});
    },
  });
}

/**
 * Dynamic response compression (`zstd` > `br` > `gzip`) for compressible HTTP payloads.
 * Preserves streaming SSR (per-chunk flush, never buffers streams), `206` / `Range` /
 * `Content-Range`, `Cache-Control: no-transform`, `Vary` merging (e.g. `Origin, Accept-Encoding`)
 * on both compressed and identity representations, multi-value `Set-Cookie` headers from Elysia's
 * `set.headers`, and representation-specific ETags for `304`.
 */
export function compression() {
  return new Elysia({ name: "evumi-compression" }).mapResponse(
    { as: "global" },
    async ({ request, response, set }) => {
      const setHeaders = set.headers as RawSetHeaders;
      const isRangeRequest = request.headers.has("range");
      const encoding =
        request.method === "HEAD" || isRangeRequest
          ? null
          : negotiateEncoding(request.headers.get("accept-encoding"));

      if (response instanceof Response) {
        const res = response;
        if (
          res.status < 200 ||
          res.status === 204 ||
          res.status === 206 ||
          res.status === 304 ||
          (res.status >= 300 && res.status < 400)
        ) {
          return res;
        }
        if (
          res.headers.has("content-encoding") ||
          res.headers.has("content-range") ||
          getSetHeader(setHeaders, "content-encoding") !== undefined ||
          getSetHeader(setHeaders, "content-range") !== undefined ||
          isRangeRequest ||
          isAttachment(res.headers.get("content-disposition") ?? getSetHeader(setHeaders, "content-disposition")) ||
          hasNoTransform(res.headers.get("cache-control")) ||
          hasNoTransform(getSetHeader(setHeaders, "cache-control"))
        ) {
          return res;
        }
        const contentType = res.headers.get("content-type") ?? getSetHeader(setHeaders, "content-type") ?? "";
        if (!COMPRESSIBLE_RE.test(contentType)) return res;

        const clHeader = res.headers.get("content-length") ?? getSetHeader(setHeaders, "content-length") ?? null;
        const declaredLength =
          clHeader !== null && /^\d+$/.test(clHeader.trim()) ? Number(clHeader.trim()) : null;
        if (declaredLength !== null && declaredLength < MIN_COMPRESS_BYTES) {
          return res;
        }

        const headers = new Headers(res.headers);
        // Merge any Vary tokens from set.headers (e.g. CORS `Origin`) so returning a Response with
        // `Vary: Accept-Encoding` does not cause Elysia to drop `set.headers.vary`.
        appendVaryList(headers, getSetHeader(setHeaders, "vary"));
        appendVary(headers, "Accept-Encoding");

        if (!encoding) {
          const rawEtag = headers.get("etag") ?? getSetHeader(setHeaders, "etag") ?? null;
          if (
            rawEtag &&
            (request.method === "GET" || request.method === "HEAD") &&
            etagMatches(request.headers.get("if-none-match"), rawEtag)
          ) {
            await res.body?.cancel().catch(() => {});
            headers.set("etag", rawEtag);
            headers.delete("content-length");
            deleteSetHeader(setHeaders, "content-length");
            return new Response(null, { status: 304, headers });
          }
          return new Response(res.body, {
            status: res.status,
            statusText: res.statusText,
            headers,
          });
        }

        const rawEtag = headers.get("etag") ?? getSetHeader(setHeaders, "etag") ?? null;
        const finalEtag = rawEtag ? variantEtag(rawEtag, encoding) : null;
        if (finalEtag) {
          headers.set("etag", finalEtag);
          if (
            request.method === "GET" &&
            etagMatches(request.headers.get("if-none-match"), finalEtag)
          ) {
            await res.body?.cancel().catch(() => {});
            headers.set("content-encoding", encoding);
            headers.delete("content-length");
            deleteSetHeader(setHeaders, "content-length");
            return new Response(null, { status: 304, headers });
          }
        }
        if (!res.body) {
          return new Response(null, {
            status: res.status,
            statusText: res.statusText,
            headers,
          });
        }
        headers.set("content-encoding", encoding);
        headers.delete("content-length");
        deleteSetHeader(setHeaders, "content-length");
        return new Response(compressStream(res.body, encoding), {
          status: res.status,
          statusText: res.statusText,
          headers,
        });
      }

      if (response === null || response === undefined) return;
      if (response instanceof Uint8Array || response instanceof Blob) return;

      const status = typeof set.status === "number" ? set.status : 200;
      if (status < 200 || status === 204 || status === 206 || status === 304 || (status >= 300 && status < 400)) {
        return;
      }

      let raw: Uint8Array<ArrayBuffer>;
      let defaultContentType: string;
      if (typeof response === "string") {
        if (response.length < MIN_COMPRESS_BYTES && Buffer.byteLength(response, "utf8") < MIN_COMPRESS_BYTES) {
          return;
        }
        raw = toBodyBytes(Buffer.from(response, "utf8"));
        defaultContentType = "text/plain; charset=utf-8";
      } else if (typeof response === "object") {
        const json = JSON.stringify(response);
        raw = toBodyBytes(Buffer.from(json, "utf8"));
        if (raw.byteLength < MIN_COMPRESS_BYTES) return;
        defaultContentType = "application/json; charset=utf-8";
      } else {
        return;
      }

      const contentType = getSetHeader(setHeaders, "content-type") ?? defaultContentType;
      if (
        getSetHeader(setHeaders, "content-encoding") !== undefined ||
        getSetHeader(setHeaders, "content-range") !== undefined ||
        isRangeRequest ||
        isAttachment(getSetHeader(setHeaders, "content-disposition")) ||
        hasNoTransform(getSetHeader(setHeaders, "cache-control")) ||
        !COMPRESSIBLE_RE.test(contentType)
      ) {
        return;
      }

      // Set ONLY headers owned/updated by compression; Elysia merges all remaining `set.headers`
      // (including multi-value `Set-Cookie` arrays, CORS headers, and Cache-Control) cleanly
      // onto the returned Response without flattening arrays via String() or duplicating cookies.
      const headers = new Headers();
      headers.set("content-type", contentType);
      appendVaryList(headers, getSetHeader(setHeaders, "vary"));
      // Eligible >= 1 KB response: always emit Vary: Accept-Encoding, even for identity responses.
      appendVary(headers, "Accept-Encoding");

      const rawEtag = getSetHeader(setHeaders, "etag") ?? null;

      if (!encoding) {
        if (
          rawEtag &&
          (request.method === "GET" || request.method === "HEAD") &&
          etagMatches(request.headers.get("if-none-match"), rawEtag)
        ) {
          headers.set("etag", rawEtag);
          deleteSetHeader(setHeaders, "content-length");
          return new Response(null, { status: 304, headers });
        }
        // The server drops a HEAD body itself but takes Content-Length from it; a null body would report 0.
        return new Response(raw, { status, headers });
      }

      const compressed = compressBuffer(raw, encoding);
      const useCompressed = compressed.byteLength < raw.byteLength;
      const finalEtag = rawEtag ? variantEtag(rawEtag, useCompressed ? encoding : null) : null;
      if (finalEtag) {
        headers.set("etag", finalEtag);
        if (
          request.method === "GET" &&
          etagMatches(request.headers.get("if-none-match"), finalEtag)
        ) {
          if (useCompressed) headers.set("content-encoding", encoding);
          deleteSetHeader(setHeaders, "content-length");
          return new Response(null, { status: 304, headers });
        }
      }
      if (useCompressed) {
        headers.set("content-encoding", encoding);
        deleteSetHeader(setHeaders, "content-length");
        return new Response(compressed, { status, headers });
      }
      return new Response(raw, { status, headers });
    },
  );
}
