import { Elysia } from "elysia";

import {
  trackerAssetFiles,
  trackerPackageFilename,
  trackerPackagePath,
} from "@evumi/tracker-assets";
import { HttpError } from "@evumi/shared";

const RESERVED_SCRIPT_PREFIXES = ["/api", "/health", "/_evumi", "/.well-known", "/sdk"];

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

async function serveTrackerScript(name: string) {
  const files = (trackerAssetFiles(name) ?? []).map((path) => Bun.file(path));
  if (!files.length || !(await Promise.all(files.map((file) => file.exists()))).every(Boolean))
    throw new HttpError(404, "Tracker asset not found");
  // A script with add-on flags (web-vitals) is its capture variant followed by each add-on.
  const body = files.length === 1 ? files[0]! : (await Promise.all(files.map((file) => file.text()))).join("\n");
  return new Response(body, {
    headers: {
      "content-type":
        name === "LICENSE" ? "text/plain" : "application/javascript",
      "cache-control": "public, max-age=3600",
      "x-content-type-options": "nosniff",
    },
  });
}

export function assetsModule(options?: { customScriptPath?: string }) {
  const customPath = parseCustomScriptPath(
    options?.customScriptPath !== undefined
      ? options.customScriptPath
      : process.env.CUSTOM_SCRIPT_PATH,
  );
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
