import { readdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { brotliCompressSync, constants as zlibConstants } from "node:zlib";

const MIN_BYTES = 1024;
const COMPRESSIBLE_EXTS = new Set([".js", ".mjs", ".css", ".html", ".json", ".svg", ".txt", ".xml", ".webmanifest"]);
const CONCURRENCY = 8;

async function collectFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return out;
    throw error;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collectFiles(full)));
    } else if (entry.isFile() && COMPRESSIBLE_EXTS.has(extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

const clientDir = resolve(process.argv[2] || "apps/web/dist/client");
const files = await collectFiles(clientDir);
let written = 0;
let savedBytes = 0;

let cursor = 0;
async function worker() {
  while (cursor < files.length) {
    const file = files[cursor++]!;
    const raw = await readFile(file);
    if (raw.byteLength < MIN_BYTES) continue;
    const br = brotliCompressSync(raw, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
    });
    const gz = Bun.gzipSync(raw, { level: 9 });
    if (br.byteLength < raw.byteLength) {
      await writeFile(`${file}.br`, br);
      written++;
      savedBytes += raw.byteLength - br.byteLength;
    }
    if (gz.byteLength < raw.byteLength) {
      await writeFile(`${file}.gz`, gz);
      written++;
    }
  }
}

await Promise.all(Array.from({ length: Math.min(CONCURRENCY, files.length) }, () => worker()));
console.log(`Pre-compressed ${files.length} web assets (${written} sidecars, ${(savedBytes / 1024).toFixed(1)} KiB saved via brotli)`);
