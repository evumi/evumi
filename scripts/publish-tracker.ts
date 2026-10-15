import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import tracker from "../packages/tracker/package.json";

const registry = "https://npm.pkg.github.com";
const archive = `packages/tracker-assets/public/evumi-tracker-${tracker.version}.tgz`;
const integrity =
  "sha512-" +
  createHash("sha512")
    .update(await readFile(archive))
    .digest("base64");
const channel = process.env.RELEASE_CHANNEL;
if (!["latest", "next"].includes(channel || ""))
  throw new Error("Invalid release channel");
async function current() {
  const result = Bun.spawn(
    [
      "npm",
      "view",
      `${tracker.name}@${tracker.version}`,
      "dist.integrity",
      "--json",
      "--registry=" + registry,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [output, error, code] = await Promise.all([
    new Response(result.stdout).text(),
    new Response(result.stderr).text(),
    result.exited,
  ]);
  if (code === 0) return JSON.parse(output) as string;
  if (output.includes("E404") || error.includes("E404")) return null;
  throw new Error(
    "Cannot inspect GitHub package version; check registry permissions",
  );
}
const existing = await current();
if (existing && existing !== integrity)
  throw new Error(
    "Published tracker bytes differ; use a new version rather than overwriting",
  );
if (!existing) {
  const publish = Bun.spawn(
    [
      "npm",
      "publish",
      archive,
      "--registry=" + registry,
      "--access=restricted",
      "--tag=" + channel,
      "--ignore-scripts",
    ],
    { stdout: "inherit", stderr: "inherit" },
  );
  if (await publish.exited) throw new Error("Tracker publication failed");
}
if ((await current()) !== integrity)
  throw new Error("Registry integrity does not match release tarball");
console.log(`Verified ${tracker.name}@${tracker.version} archive integrity`);
