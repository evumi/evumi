import { gzipSync } from "bun";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { bundleOptions } from "./bundle";

const root = import.meta.dir;
// What ships: the build's own options, inlined brand icons included. code is the same bundle
// without the icons, the part that grows with features. The SDK renders Evumi's own report
// components (charts engine and Tailwind merge shared with the host), which puts code near
// 100 KB; budgets sit a little above the current sizes so growth is a decision, not drift.
const options = await bundleOptions();
const codeOnly = { ...options, define: { __EVUMI_BRAND_ICONS__: "{}" } };
const budgets = { main: 235_000, code: 110_000, connect: 15_000, css: 25_000 } as const;

async function gzipBundle(entry: string, opts = options) {
  const result = await Bun.build({ ...opts, entrypoints: [join(root, entry)] });
  if (!result.success) throw new Error(result.logs.map(String).join("\n"));
  const output = result.outputs[0];
  if (!output) throw new Error(`no output for ${entry}`);
  const code = await output.arrayBuffer();
  return gzipSync(new Uint8Array(code)).byteLength;
}

function gzipFile(path: string) {
  if (!existsSync(path)) throw new Error(`${path} is missing; run bun run build first`);
  return gzipSync(readFileSync(path)).byteLength;
}

const sizes = {
  main: await gzipBundle("src/index.ts"),
  code: await gzipBundle("src/index.ts", codeOnly),
  connect: await gzipBundle("src/connect.ts"),
  css: gzipFile(join(root, "dist/styles.css")),
};

let failed = false;
for (const [name, bytes] of Object.entries(sizes) as [keyof typeof sizes, number][]) {
  const budget = budgets[name];
  const ok = bytes <= budget;
  failed ||= !ok;
  console.log(`${name.padEnd(8)} ${(bytes / 1000).toFixed(1)} KB gzip (budget ${(budget / 1000).toFixed(0)} KB) ${ok ? "ok" : "OVER"}`);
}
if (failed) process.exit(1);
