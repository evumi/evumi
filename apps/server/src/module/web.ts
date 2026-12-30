import { Elysia } from "elysia";
import { readdir, stat } from "node:fs/promises";
import { resolve, join } from "node:path";
import { fastPathname } from "../constants";
import {
  COMPRESSIBLE_RE,
  etagMatches,
  negotiateEncoding,
  variantEtag,
  type SupportedEncoding,
} from "../middleware/compression";
import { retainAssets, retainedAsset } from "../services/retained-assets";

type StaticEntry = {
  path: string;
  brPath?: string;
  gzPath?: string;
  etag: string;
  cacheControl: string;
  contentType: string;
  size: number;
};

function cacheControlFor(pathname: string): string {
  if (pathname.startsWith("/assets/")) return "public, max-age=31536000, immutable";
  if (/\.(?:avif|gif|ico|jpe?g|png|svg|webp)$/i.test(pathname)) return "public, max-age=86400";
  return "no-cache";
}

/** Indexes built client assets once at startup so SSR routes perform 0 filesystem syscalls. */
async function buildStaticIndex(dist: string): Promise<Map<string, StaticEntry>> {
  const index = new Map<string, StaticEntry>();
  const sidecars = new Set<string>();
  const files: Array<{ pathname: string; fullPath: string }> = [];

  async function walk(dir: string, prefix: string) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      const rel = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(fullPath, rel);
      } else if (entry.isFile()) {
        if (entry.name.endsWith(".br") || entry.name.endsWith(".gz")) {
          sidecars.add(rel);
        } else {
          files.push({ pathname: rel, fullPath });
        }
      }
    }
  }

  await walk(dist, "");
  await Promise.all(
    files.map(async ({ pathname, fullPath }) => {
      const info = await stat(fullPath);
      const bunFile = Bun.file(fullPath);
      const brRel = `${pathname}.br`;
      const gzRel = `${pathname}.gz`;
      index.set(pathname, {
        path: fullPath,
        ...(sidecars.has(brRel) ? { brPath: `${fullPath}.br` } : {}),
        ...(sidecars.has(gzRel) ? { gzPath: `${fullPath}.gz` } : {}),
        etag: `"${info.size.toString(36)}-${Math.trunc(info.mtimeMs).toString(36)}"`,
        cacheControl: cacheControlFor(pathname),
        contentType: bunFile.type || "application/octet-stream",
        size: info.size,
      });
    }),
  );
  return index;
}

/** Register last: static files and TanStack SSR must never consume API routes. */
export async function webModule(options: { cacheDirectory?: string; distDirectory?: string } = {}) {
  const dist = resolve(options.distDirectory ?? "apps/web/dist/client");
  if (options.cacheDirectory) await retainAssets(dist, options.cacheDirectory);
  const staticIndex = await buildStaticIndex(dist);
  const serverEntry = resolve("apps/web/dist/server/server.js");
  const ssr =
    !options.distDirectory && (await Bun.file(serverEntry).exists())
      ? (await import(serverEntry)).default
      : null;
  return new Elysia({ name: "evumi-web" }).get(
    "/*",
    async ({ request }) => {
      const rawPath = fastPathname(request.url);
      let pathname: string;
      try {
        pathname = rawPath.includes("%") ? decodeURIComponent(rawPath) : rawPath;
      } catch {
        return new Response("Bad request", { status: 400 });
      }
      if (pathname.startsWith("/api/"))
        return new Response("Not found", { status: 404 });
      const entry = staticIndex.get(pathname);
      if (entry) {
        const isRange = request.headers.has("range");
        // Negotiate ONLY from sidecars that actually exist for this asset.
        const available: SupportedEncoding[] = [];
        if (!isRange) {
          if (entry.brPath) available.push("br");
          if (entry.gzPath) available.push("gzip");
        }
        const enc = available.length
          ? negotiateEncoding(request.headers.get("accept-encoding"), available)
          : null;
        const etag = variantEtag(entry.etag, enc);
        const baseHeaders: Record<string, string> = {
          "cache-control": entry.cacheControl,
          "content-type": entry.contentType,
          etag,
        };
        // Also without sidecars, and on 206/304: the compression middleware may encode the plain 200.
        if (entry.brPath || entry.gzPath || COMPRESSIBLE_RE.test(entry.contentType)) baseHeaders.vary = "Accept-Encoding";
        if (enc) baseHeaders["content-encoding"] = enc;
        if (etagMatches(request.headers.get("if-none-match"), etag)) {
          return new Response(null, { status: 304, headers: baseHeaders });
        }
        if (enc === "br" && entry.brPath) {
          return new Response(Bun.file(entry.brPath), { headers: baseHeaders });
        }
        if (enc === "gzip" && entry.gzPath) {
          return new Response(Bun.file(entry.gzPath), { headers: baseHeaders });
        }
        // The declared length keeps small files out of dynamic compression; Bun sets its own for ranges.
        if (!isRange) baseHeaders["content-length"] = String(entry.size);
        return new Response(Bun.file(entry.path), { headers: baseHeaders });
      }
      if (options.cacheDirectory && pathname.startsWith("/assets/")) {
        const cached = await retainedAsset(options.cacheDirectory, pathname);
        if (cached) {
          const file = Bun.file(cached);
          return new Response(file, {
            headers: {
              "cache-control": "public, max-age=31536000, immutable",
              ...(COMPRESSIBLE_RE.test(file.type) ? { vary: "Accept-Encoding" } : {}),
            },
          });
        }
      }
      if (ssr) return ssr.fetch(request);
      return new Response(
        "Evumi API is running. Start the web development server on port 3000, or run bun run build.",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    },
  );
}
