import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";

const root = import.meta.dir;
const dist = resolve(root, "dist");
await mkdir(dist, { recursive: true });
const external = ["react", "react-dom", "react/jsx-runtime", "@tanstack/react-query"];
const iconDirectory = resolve(root, "../../apps/web/public/icons/brands");
const manifest = JSON.parse(await readFile(resolve(iconDirectory, "sources.json"), "utf8")) as Record<string, { file: string }>;
const mime: Record<string, string> = { ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".webp": "image/webp", ".jpg": "image/jpeg", ".jpeg": "image/jpeg" };
const icons: Record<string, string> = {};
for (const { file } of Object.values(manifest)) {
  const type = mime[extname(file).toLowerCase()];
  if (!type || basename(file) !== file) throw new Error(`Invalid brand asset: ${file}`);
  icons[file] = `data:${type};base64,${(await readFile(resolve(iconDirectory, file))).toString("base64")}`;
}
const built = await Bun.build({ define: { __EVUMI_BRAND_ICONS__: JSON.stringify(icons) }, entrypoints: [resolve(root, "src/index.ts"), resolve(root, "src/connect.ts")], outdir: dist, target: "browser", external, minify: true,
  // Hosts load React's production build, whose jsx-dev-runtime has no jsxDEV.
  jsx: { development: false } });
if (!built.success) throw new Error(built.logs.join("\n"));
for (const output of built.outputs) {
  if ((await output.text()).includes("react/jsx-dev-runtime")) throw new Error(`${basename(output.path)} imports react/jsx-dev-runtime`);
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
