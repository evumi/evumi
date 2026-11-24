// Bundle options shared by build.ts and size.ts, so the size budget measures what ships.
import type { BunPlugin } from "bun";
import { readFile } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";

const root = import.meta.dir;

// Peers come from the host. @tanstack/charts and tailwind-merge are libraries a React host
// (Berth) already ships; sharing its copy keeps the charts engine out of the SDK.
export const external = ["react", "react-dom", "react/jsx-runtime", "@tanstack/react-query", "@tanstack/charts", "tailwind-merge"];

// Report modules the SDK never renders, replaced by inert stubs:
// - world-map: the SDK's report panels never offer the map tab, yet ReportPanel imports WorldMap,
//   and with it the world geometry and d3-geo (~100 KB gzip).
// - chart-annotations: chart annotations belong to Evumi's own dashboard (OverviewChart only renders
//   them with `annotations`, which the SDK never passes). Their dialog, menu, router link and
//   session API calls must not ship to hosts.
const stubs: Record<string, string> = {
  "world-map": "export function WorldMap() { return null; }",
  "chart-annotations": "export function AnnotatedTrendChart() { return null; }",
};
const sdkStubs: BunPlugin = {
  name: "evumi-sdk-stubs",
  setup(build) {
    build.onResolve({ filter: /\/(world-map|chart-annotations)$/ }, (args) => {
      const name = args.path.slice(args.path.lastIndexOf("/") + 1);
      return args.importer.includes("/features/reports/") ? { path: name, namespace: "evumi-sdk-stub" } : undefined;
    });
    build.onLoad({ filter: /.*/, namespace: "evumi-sdk-stub" }, (args) => ({ contents: stubs[args.path]!, loader: "js" }));
  },
};

export const plugins = [sdkStubs];

// Icons render at 18 px; the largest source is a few KB.
const maxBrandIconBytes = 16_000;
const mime: Record<string, string> = { ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".webp": "image/webp", ".jpg": "image/jpeg", ".jpeg": "image/jpeg" };

// brandIcons inlines every brand icon: hosts get them without serving Evumi's assets.
export async function brandIcons(): Promise<Record<string, string>> {
  const iconDirectory = resolve(root, "../../apps/web/public/icons/brands");
  const manifest = JSON.parse(await readFile(resolve(iconDirectory, "sources.json"), "utf8")) as Record<string, { file: string }>;
  const icons: Record<string, string> = {};
  for (const { file } of Object.values(manifest)) {
    const type = mime[extname(file).toLowerCase()];
    if (!type || basename(file) !== file) throw new Error(`Invalid brand asset: ${file}`);
    const bytes = await readFile(resolve(iconDirectory, file));
    // Every icon ships in the bundle; one oversized source once added 300 KB.
    if (bytes.length > maxBrandIconBytes) throw new Error(`Brand asset ${file} is ${bytes.length} bytes; shrink it below ${maxBrandIconBytes}`);
    // SVG stays text, which gzip compresses; base64 would hide its repetition (~10 KB gzip).
    icons[file] = type === "image/svg+xml" ? `data:${type},${encodeURIComponent(bytes.toString("utf8"))}` : `data:${type};base64,${bytes.toString("base64")}`;
  }
  return icons;
}

export async function bundleOptions() {
  return {
    define: { __EVUMI_BRAND_ICONS__: JSON.stringify(await brandIcons()) },
    target: "browser" as const,
    external,
    plugins,
    minify: true,
    // Hosts load React's production build, whose jsx-dev-runtime has no jsxDEV.
    jsx: { development: false },
  };
}
