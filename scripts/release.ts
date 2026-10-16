import { readFile, mkdir, writeFile, appendFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import app from "../package.json";
import tracker from "../packages/tracker/package.json";

export function releaseInfo(
  tag: string,
  version: string,
  trackerVersion: string,
  changelog: string,
) {
  if (
    !/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/.test(
      tag,
    )
  )
    throw new Error("Use a semantic version tag such as v0.1.0");
  if (tag !== `v${version}` || version !== trackerVersion)
    throw new Error("Tag, app and tracker versions must match");
  const heading = `## [${version}] - `;
  const start = changelog.indexOf(heading);
  if (start < 0 || (start > 0 && changelog[start - 1] !== "\n"))
    throw new Error("Missing versioned changelog entry");
  const end = changelog.indexOf("\n## [", start + heading.length);
  const notes = changelog.slice(start, end < 0 ? undefined : end).trim();
  if (
    !/^## \[[^\]]+\] - \d{4}-\d{2}-\d{2}\n/.test(notes) ||
    notes.split("\n").slice(1).join("\n").trim().length < 40
  )
    throw new Error("Release notes need a date and meaningful content");
  const prerelease = version.includes("-");
  return {
    version,
    tag,
    prerelease,
    channel: prerelease ? "next" : "latest",
    notes: `${notes}\n`,
  };
}

if (import.meta.main) {
  const directory = resolve(".release");
  await mkdir(directory, { recursive: true });
  if (process.argv[2] === "prepare") {
    const meta = releaseInfo(
      process.argv[3] || "",
      app.version,
      tracker.version,
      await readFile("CHANGELOG.md", "utf8"),
    );
    if (
      tracker.name !== "@evumi/tracker" ||
      "publishConfig" in tracker
    )
      throw new Error("Unexpected tracker publishing configuration");
    await writeFile(
      resolve(directory, "meta.json"),
      JSON.stringify(meta, null, 2),
    );
    await writeFile(resolve(directory, "notes.md"), meta.notes);
    if (process.env.GITHUB_OUTPUT)
      await appendFile(
        process.env.GITHUB_OUTPUT,
        `version=${meta.version}\nprerelease=${meta.prerelease}\nchannel=${meta.channel}\n`,
      );
    console.log(
      `Prepared ${meta.tag}: Docker image, tracker and release notes`,
    );
  } else if (process.argv[2] === "manifest") {
    const digest = process.argv[3] || "";
    if (!/^sha256:[a-f0-9]{64}$/.test(digest))
      throw new Error("Missing published Docker digest");
    const meta = JSON.parse(
      await readFile(resolve(directory, "meta.json"), "utf8"),
    ) as ReturnType<typeof releaseInfo>;
    const archive = `evumi-tracker-${meta.version}.tgz`;
    const sha256 = createHash("sha256")
      .update(await readFile(`packages/tracker-assets/public/${archive}`))
      .digest("hex");
    const image = `ghcr.io/evumi/evumi@${digest}`;
    const manifest = {
      version: meta.version,
      tag: meta.tag,
      commit: process.env.GITHUB_SHA || null,
      image: {
        tag: `ghcr.io/evumi/evumi:${meta.version}`,
        digest,
        platforms: ["linux/amd64", "linux/arm64"],
      },
      tracker: {
        name: tracker.name,
        version: meta.version,
        registry: "https://registry.npmjs.org",
        registries: ["https://registry.npmjs.org", "https://npm.pkg.github.com"],
        archive,
        sha256,
      },
    };
    await writeFile(
      resolve(directory, "release-manifest.json"),
      JSON.stringify(manifest, null, 2) + "\n",
    );
    await writeFile(
      resolve(directory, "compose.release.yml"),
      `# Combine with the repository compose.yml; preserve existing data mounts.\nservices:\n  app:\n    image: ${image}\n  analytics:\n    image: ${image}\n`,
    );
    await writeFile(
      resolve(directory, "notes.md"),
      `${meta.notes}\n### Published artifacts\n\nDocker: \`${image}\`\n\nTracker: \`@evumi/tracker@${meta.version}\` on public npm and private GitHub Packages.\n\nArchive SHA-256: \`${sha256}\`\n\nSee the attached manifest and Compose override. The npm tracker is public. GitHub Packages and the Docker image remain private.\n`,
    );
    console.log("Wrote release manifest and pinned Compose override");
  } else
    throw new Error(
      "Usage: bun scripts/release.ts prepare <tag> | manifest <digest>",
    );
}
