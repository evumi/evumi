import { gzipSync } from "bun";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = import.meta.dir;
const peers = ["react", "react-dom", "react/jsx-runtime", "@tanstack/react-query"];
const budgets = { main: 70_000, connect: 15_000, css: 25_000 } as const;

async function gzipBundle(entry: string) {
  const result = await Bun.build({
    entrypoints: [join(root, entry)],
    minify: true,
    target: "browser",
    external: peers,
  });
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
