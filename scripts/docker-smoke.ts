import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const expected = process.env.EXPECTED_ARCH;
if (!expected || !["amd64", "arm64"].includes(expected)) throw new Error("Set EXPECTED_ARCH to amd64 or arm64");
if (process.platform !== "linux" || process.arch !== (expected === "amd64" ? "x64" : "arm64"))
  throw new Error(`Wrong runtime platform: ${process.platform}/${process.arch}; expected linux/${expected}`);

// Resolve from the consuming workspace; never open a persistent analytics database.
const requireAnalytics = createRequire(new URL("../packages/analytics/package.json", import.meta.url));
const { DuckDBInstance } = requireAnalytics("@duckdb/node-api");
const instance = await DuckDBInstance.create(":memory:", { memory_limit: "32MB", threads: "1" });
try {
  const connection = await instance.connect();
  try {
    const result = (await connection.runAndReadAll("SELECT 1 AS value")).getRowObjectsJson();
    if (result[0]?.value !== 1) throw new Error("DuckDB native binding returned an unexpected result");
  } finally { connection.closeSync(); }
} finally { instance.closeSync(); }

const server = (await import(resolve("apps/web/dist/server/server.js"))).default;
if (typeof server?.fetch !== "function") throw new Error("Compiled dashboard server did not load");
await import("../packages/i18n/src/index");
const app = JSON.parse(await readFile("package.json", "utf8"));
const tracker = JSON.parse(await readFile("packages/tracker/package.json", "utf8"));
if (app.version !== tracker.version) throw new Error("App and tracker versions differ");
const archive = `evumi-tracker-${app.version}.tgz`;
const path = resolve("packages/tracker-assets/public", archive);
const proc = Bun.spawn(["tar", "-xOzf", path, "package/package.json"], { stdout: "pipe", stderr: "pipe" });
const [packed, error, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
if (code) throw new Error(`Could not inspect tracker archive: ${error}`);
const metadata = JSON.parse(packed);
if (metadata.name !== "@evumi/tracker" || metadata.version !== app.version) throw new Error("Wrong tracker archive version");
const digest = createHash("sha256").update(await readFile(path)).digest("hex");
if ((await readFile(`${path}.sha256`, "utf8")).trim() !== `${digest}  ${archive}`)
  throw new Error("Tracker archive does not match its verified checksum");
console.log(`Verified linux/${expected}: DuckDB SELECT 1, compiled dashboard, i18n and tracker ${app.version}`);
