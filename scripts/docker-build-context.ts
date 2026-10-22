import { createHash } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

const artifactDirectories = [
  "apps/web/dist",
  "packages/i18n/src/paraglide",
  "packages/tracker-assets/public",
] as const;

async function checkPortableFiles(path: string): Promise<number> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new Error(`Build assets must not contain symlinks: ${path}`);
  if (info.isDirectory()) {
    let files = 0;
    for (const name of await readdir(path)) {
      if (name === "node_modules") throw new Error(`Build assets must not contain node_modules: ${path}`);
      files += await checkPortableFiles(join(path, name));
    }
    return files;
  }
  if (!info.isFile() || /\.(?:node|so(?:\.[\d.]+)?|dylib|dll|exe|a|o)$/i.test(path))
    throw new Error(`Build assets must contain only portable files: ${path}`);
  return 1;
}

/** A named context replaces Docker's build stage, never its target-arch dependencies. */
export async function prepareDockerBuildContext(root: string) {
  const app = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const tracker = JSON.parse(await readFile(join(root, "packages/tracker/package.json"), "utf8"));
  if (app.version !== tracker.version) throw new Error("App and tracker versions must match");
  const publicDirectory = join(root, "packages/tracker-assets/public");
  const archive = `evumi-tracker-${tracker.version}.tgz`;
  for (const file of [
    "apps/web/dist/server/server.js",
    "packages/i18n/src/paraglide/messages.js",
    "packages/i18n/src/paraglide/runtime.js",
    "packages/i18n/src/paraglide/server.js",
    "packages/tracker-assets/public/script.js",
  ]) {
    if (!(await lstat(join(root, file))).isFile()) throw new Error(`Missing built asset: ${file}`);
  }
  if (!(await readdir(join(root, "apps/web/dist/client/assets"))).some(file => file.endsWith(".js")))
    throw new Error("Missing compiled dashboard client assets");
  const variants = (await readdir(publicDirectory)).filter(file => /^script(?:\..+)?\.js$/.test(file));
  if (variants.length !== 1024) throw new Error(`Expected 1024 tracker variants, found ${variants.length}`);
  const digest = createHash("sha256").update(await readFile(join(publicDirectory, archive))).digest("hex");
  const checksum = (await readFile(join(publicDirectory, `${archive}.sha256`), "utf8")).trim();
  if (checksum !== `${digest}  ${archive}`) throw new Error("Run sdk:verify before preparing Docker build assets");
  let files = 0;
  for (const directory of artifactDirectories) files += await checkPortableFiles(join(root, directory));

  const release = join(root, ".release");
  await mkdir(release, { recursive: true });
  const temporary = await mkdtemp(join(release, "docker-build-"));
  const destination = join(release, "docker-build");
  try {
    for (const directory of artifactDirectories) {
      const target = join(temporary, "app", directory);
      await mkdir(resolve(target, ".."), { recursive: true });
      await cp(join(root, directory), target, { recursive: true, errorOnExist: true, force: false });
    }
    await rm(destination, { recursive: true, force: true });
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  return { destination, files, version: tracker.version as string };
}

if (import.meta.main) {
  const result = await prepareDockerBuildContext(resolve(import.meta.dir, ".."));
  console.log(`Prepared ${result.files} portable files for Evumi ${result.version} in ${result.destination}`);
}
