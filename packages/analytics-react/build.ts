import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { bundleOptions } from "./bundle";

const root = import.meta.dir;
const dist = resolve(root, "dist");
await mkdir(dist, { recursive: true });
const built = await Bun.build({ ...(await bundleOptions()), entrypoints: [resolve(root, "src/index.ts"), resolve(root, "src/connect.ts")], outdir: dist });
if (!built.success) throw new Error(built.logs.join("\n"));
for (const output of built.outputs) {
  const text = await output.text();
  if (text.includes("react/jsx-dev-runtime")) throw new Error(`${basename(output.path)} imports react/jsx-dev-runtime`);
  // Dashboard chart annotations are stubbed out (bundle.ts); their session API must not ship.
  if (text.includes("/annotations")) throw new Error(`${basename(output.path)} bundles dashboard annotations`);
}
async function tailwind(input: string, output: string, cwd = root) {
  const process = Bun.spawn(["bunx", "tailwindcss", "-i", input, "-o", output, "--minify"], { cwd, stdout: "inherit", stderr: "inherit" });
  if (await process.exited) throw new Error("Tailwind build failed");
}
await tailwind("src/styles.css", "dist/styles.css");
await tailwind(resolve(root, "../../apps/web/src/styles.css"), resolve(dist, "original.css"), resolve(root, "../../apps/web"));
const originalCss = await readFile(resolve(dist, "original.css"), "utf8");
const themeSelector = "@layer theme{:root,:host{";
if (!originalCss.includes(themeSelector)) throw new Error("Original theme variables could not be scoped");
const original = originalCss.replace(themeSelector, "@layer theme{:scope{");
await rm(resolve(dist, "original.css"), { force: true });
const theme = await readFile(resolve(root, "../ui/src/theme.css"), "utf8");
const light = theme.slice(theme.indexOf(":root body {"), theme.indexOf(":root.dark body {"));
const dark = theme.slice(theme.indexOf(":root.dark body {"), theme.indexOf("}", theme.indexOf(":root.dark body {")) + 1);
const scopedTheme = light.replace(":root body", ".evumi-root") + dark.replace(":root.dark body", '.evumi-root[data-theme="dark"]') + `@media (prefers-color-scheme: dark) { ${dark.replace(":root.dark body", '.evumi-root[data-theme="system"]')} }`;
await writeFile(resolve(dist, "styles.css"), `${await readFile(resolve(dist, "styles.css"), "utf8")}\n${scopedTheme}\n@scope (.evumi-root) { ${original} }`);

const typeBuild = Bun.spawn([resolve(root, "../../node_modules/.bin/tsc"), "-p", resolve(root, "tsconfig.build.json")], { cwd: root, stdout: "inherit", stderr: "inherit" });
if (await typeBuild.exited) throw new Error("Type declaration build failed");
await rm(resolve(dist, "types"), { recursive: true, force: true });
await cp(resolve(dist, "type-build/packages/analytics-react/src"), resolve(dist, "types"), { recursive: true });
await rm(resolve(dist, "type-build"), { recursive: true, force: true });
