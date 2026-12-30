import { Elysia } from "elysia";
import { createHash } from "node:crypto";
import { brotliCompressSync, constants as zlibConstants } from "node:zlib";

import {
  trackerAssetFiles,
  trackerPackageFilename,
  trackerPackagePath,
  trackerScriptExplicitFlags,
} from "@evumi/tracker-assets";
import { HttpError } from "@evumi/shared";
import {
  etagMatches,
  negotiateEncoding,
  variantEtag,
  type SupportedEncoding,
} from "../middleware/compression";

const RESERVED_SCRIPT_PREFIXES = ["/api", "/health", "/_evumi", "/.well-known", "/sdk"];
const MAX_CACHED_SCRIPTS = 64;

type CachedScript = {
  raw: Uint8Array<ArrayBuffer>;
  gz?: Uint8Array<ArrayBuffer>;
  br?: Uint8Array<ArrayBuffer>;
  etag: string;
};

function toBodyBytes(input: Uint8Array): Uint8Array<ArrayBuffer> {
  if (input.buffer instanceof ArrayBuffer) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  return copy;
}

/** Validate optional CUSTOM_SCRIPT_PATH (e.g. "/s" -> serves scripts at "/s/:name"). */
export function parseCustomScriptPath(raw: string | undefined): string | null {
  if (raw === undefined || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/"))
    throw new Error('CUSTOM_SCRIPT_PATH must start with "/"');
  const normalized = trimmed.replace(/\/+$/, "");
  if (!normalized || normalized === "/")
    throw new Error('CUSTOM_SCRIPT_PATH must be a non-root path starting with "/"');
  if (!/^\/[A-Za-z0-9._~/-]+$/.test(normalized) || normalized.includes("//"))
    throw new Error("CUSTOM_SCRIPT_PATH contains invalid path characters");
  const segments = normalized.slice(1).split("/");
  if (segments.some((s) => s === "." || s === ".."))
    throw new Error("CUSTOM_SCRIPT_PATH cannot contain dot path segments");
  for (const reserved of RESERVED_SCRIPT_PREFIXES) {
    if (normalized === reserved || normalized.startsWith(`${reserved}/`))
      throw new Error(`CUSTOM_SCRIPT_PATH cannot shadow ${reserved}`);
  }
  return normalized;
}

/**
 * Joins a capture variant and its built-in add-ons into one ES2017-compatible script body.
 * For legacy filename flags (e.g. `script.js-errors.js`), wraps add-ons in `try ... finally`
 * so even reverse-proxied legacy URLs activate cleanly without leaking globals.
 */
export function assembleTrackerScript(parts: string[], explicitFlags: string[]): string {
  if (parts.length <= 1 || explicitFlags.length === 0) {
    return parts.join("\n");
  }
  const flagJson = JSON.stringify(
    Object.fromEntries(explicitFlags.map((flag) => [flag, true])),
  );
  return [
    parts[0]!,
    `try{try{window.__evumiScriptFlags=${flagJson}}catch(e){}`,
    ...parts.slice(1),
    `}finally{try{delete window.__evumiScriptFlags}catch(e){window.__evumiScriptFlags=void 0}}`,
  ].join("\n");
}

export function assetsModule(options?: {
  customScriptPath?: string;
  resolveFiles?: (name: string) => string[] | null;
}) {
  const resolveFiles = options?.resolveFiles ?? trackerAssetFiles;
  const scriptCache = new Map<string, CachedScript>();
  const customPath = parseCustomScriptPath(
    options?.customScriptPath !== undefined
      ? options.customScriptPath
      : process.env.CUSTOM_SCRIPT_PATH,
  );

  function buildScriptResponse(name: string, entry: CachedScript, request: Request): Response {
    const contentType = name === "LICENSE" ? "text/plain" : "application/javascript";
    const isRange = request.headers.has("range");
    const available: SupportedEncoding[] = [];
    if (!isRange) {
      if (entry.br) available.push("br");
      if (entry.gz) available.push("gzip");
    }
    const enc = available.length
      ? negotiateEncoding(request.headers.get("accept-encoding"), available)
      : null;
    const etag = variantEtag(entry.etag, enc);
    const baseHeaders: Record<string, string> = {
      "content-type": contentType,
      "cache-control": "public, max-age=3600",
      etag,
      "x-content-type-options": "nosniff",
    };
    if (entry.br || entry.gz) baseHeaders.vary = "Accept-Encoding";
    if (enc) baseHeaders["content-encoding"] = enc;
    if (etagMatches(request.headers.get("if-none-match"), etag)) {
      return new Response(null, { status: 304, headers: baseHeaders });
    }
    if (enc === "br" && entry.br) {
      return new Response(entry.br, { headers: baseHeaders });
    }
    if (enc === "gzip" && entry.gz) {
      return new Response(entry.gz, { headers: baseHeaders });
    }
    return new Response(entry.raw, { headers: baseHeaders });
  }

  async function serveTrackerScript(name: string, request: Request) {
    const cached = scriptCache.get(name);
    if (cached !== undefined) {
      return buildScriptResponse(name, cached, request);
    }
    const files = (resolveFiles(name) ?? []).map((path) => Bun.file(path));
    if (!files.length || !(await Promise.all(files.map((file) => file.exists()))).every(Boolean))
      throw new HttpError(404, "Tracker asset not found");
    const explicitFlags = trackerScriptExplicitFlags(name);
    const body =
      files.length === 1
        ? await files[0]!.text()
        : assembleTrackerScript(
            await Promise.all(files.map((file) => file.text())),
            explicitFlags,
          );
    const raw = toBodyBytes(Buffer.from(body, "utf8"));
    const gz = toBodyBytes(Bun.gzipSync(raw, { level: 9 }));
    const br = toBodyBytes(
      brotliCompressSync(raw, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
      }),
    );
    const etag = `"${createHash("sha256").update(raw).digest("base64url").slice(0, 22)}"`;
    const entry: CachedScript = {
      raw,
      ...(gz.byteLength < raw.byteLength ? { gz } : {}),
      ...(br.byteLength < raw.byteLength ? { br } : {}),
      etag,
    };
    if (scriptCache.size >= MAX_CACHED_SCRIPTS) {
      const oldest = scriptCache.keys().next().value;
      if (oldest !== undefined) scriptCache.delete(oldest);
    }
    scriptCache.set(name, entry);
    return buildScriptResponse(name, entry, request);
  }

  const app = new Elysia({ name: "evumi-assets", prefix: "" })
    .get("/js/:name", ({ params, request }) => serveTrackerScript(params.name, request))
    .get("/sdk/:name", async ({ params }) => {
      if (params.name !== trackerPackageFilename)
        throw new HttpError(404, "SDK package not found");
      const file = Bun.file(trackerPackagePath);
      if (!(await file.exists()))
        throw new HttpError(
          503,
          "Build the tracker SDK package before downloading",
        );
      return new Response(file, {
        headers: {
          "content-type": "application/gzip",
          "content-disposition": `attachment; filename="${trackerPackageFilename}"`,
          "cache-control": "public, max-age=0, must-revalidate",
          "x-content-type-options": "nosniff",
        },
      });
    });
  if (customPath && customPath !== "/js") {
    app.get(`${customPath}/:name`, ({ params, request }) => serveTrackerScript(params.name, request));
  }
  return app;
}
