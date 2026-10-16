import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { waitForRegistryIntegrity } from "./registry-integrity";
import tracker from "../packages/tracker/package.json";

const targets = {
  github: { registry: "https://npm.pkg.github.com", access: "restricted" },
  npm: { registry: "https://registry.npmjs.org", access: "public" },
} as const;
const targetName = process.env.TRACKER_REGISTRY;
if (targetName !== "github" && targetName !== "npm")
  throw new Error("Set TRACKER_REGISTRY to github or npm");
// Registry and access belong to each destination, not to the shared tarball.
const { registry, access } = targets[targetName];
// A scoped project .npmrc overrides --registry, including after setup-node.
// Pin both settings so metadata, publication and tags use the same destination.
const registryArgs = ["--registry=" + registry, "--@evumi:registry=" + registry];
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
      ...registryArgs,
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
    `Cannot inspect ${targetName} package version; check registry permissions`,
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
      ...registryArgs,
      "--access=" + access,
      "--tag=" + channel,
      "--ignore-scripts",
    ],
    { stdout: "inherit", stderr: "inherit" },
  );
  if (await publish.exited) throw new Error("Tracker publication failed");
}
await waitForRegistryIntegrity(current, integrity);
const tag = Bun.spawn([
  "npm", "dist-tag", "add", `${tracker.name}@${tracker.version}`, channel!,
  ...registryArgs,
], { stdout: "inherit", stderr: "inherit" });
if (await tag.exited) throw new Error("Tracker channel update failed");
console.log(`Verified ${tracker.name}@${tracker.version} archive integrity on ${registry}`);
