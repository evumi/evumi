import { Elysia } from "elysia";

import {
  trackerAssetFiles,
  trackerPackageFilename,
  trackerPackagePath,
  trackerScriptExplicitFlags,
} from "@evumi/tracker-assets";
import { HttpError } from "@evumi/shared";

const RESERVED_SCRIPT_PREFIXES = ["/api", "/health", "/_evumi", "/.well-known", "/sdk"];
const MAX_CACHED_SCRIPTS = 64;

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
  const scriptCache = new Map<string, string>();
  const customPath = parseCustomScriptPath(
    options?.customScriptPath !== undefined
      ? options.customScriptPath
      : process.env.CUSTOM_SCRIPT_PATH,
  );

  async function serveTrackerScript(name: string) {
    const cached = scriptCache.get(name);
    if (cached !== undefined) {
      return new Response(cached, {
        headers: {
          "content-type":
            name === "LICENSE" ? "text/plain" : "application/javascript",
          "cache-control": "public, max-age=3600",
          "x-content-type-options": "nosniff",
        },
      });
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
    if (scriptCache.size >= MAX_CACHED_SCRIPTS) {
      const oldest = scriptCache.keys().next().value;
      if (oldest !== undefined) scriptCache.delete(oldest);
    }
    scriptCache.set(name, body);
    return new Response(body, {
      headers: {
        "content-type":
          name === "LICENSE" ? "text/plain" : "application/javascript",
        "cache-control": "public, max-age=3600",
        "x-content-type-options": "nosniff",
      },
    });
  }

  const app = new Elysia({ name: "evumi-assets", prefix: "", aot: false })
    .get("/js/:name", ({ params }) => serveTrackerScript(params.name))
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
    app.get(`${customPath}/:name`, ({ params }) => serveTrackerScript(params.name));
  }
  return app;
}
