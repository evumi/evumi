import { build } from 'esbuild';
import { evumiTransport } from '../tracker-assets/transport-plugin';
import { readFile, writeFile, copyFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
const root = import.meta.dir;
const vendor = join(root, '../tracker-assets/vendor');
const manifest = await Bun.file(join(vendor, 'manifest.json')).json();
for (const [file, checksum] of Object.entries(manifest.files)) {
  const digest = createHash('sha256').update(await readFile(join(vendor, file))).digest('hex');
  if (digest !== checksum) throw new Error(`Upstream tracker checksum changed: ${file}`);
}
await rm(join(root, 'dist'), { recursive: true, force: true });
const compiler = Bun.spawn(['bun', 'x', '--no-install', 'tsc', '-p', join(root, 'tsconfig.json')], { stdout: 'inherit', stderr: 'inherit' });
if (await compiler.exited) throw new Error('Tracker TypeScript build failed');
const enabled = ['PLAUSIBLE_NPM', 'CONFIG', 'LOCAL', 'MANUAL', 'OUTBOUND_LINKS', 'FILE_DOWNLOADS', 'TAGGED_EVENTS', 'REVENUE', 'CUSTOM_PROPERTIES'];
const all = [...enabled, 'HASH', 'EXCLUSIONS', 'COMPAT', 'PAGEVIEW_PROPS', 'PLAUSIBLE_WEB', 'PLAUSIBLE_LEGACY_VARIANT'];
const define = Object.fromEntries(all.map(flag => [`COMPILE_${flag}`, String(enabled.includes(flag))]));
const metadata = await Bun.file(join(vendor, 'package.json')).json();
define.COMPILE_TRACKER_SCRIPT_VERSION = String(metadata.tracker_script_version);
// Upstream has its npm export commented out for its own compiler. Expose it in a virtual entry;
// source files and the MIT tracker implementation remain unchanged and checksummed.
const source = await readFile(join(vendor, 'src/plausible.js'), 'utf8');
// Ship upstream inside the importing bundle: a lazily loaded chunk that fails once stays failed in
// native ESM, Vite and Turbopack for the page lifetime. Upstream reads location at module scope, so
// keep evaluation behind a function for SSR.
const upstream = await build({ plugins: [evumiTransport], stdin: { contents: source + '\nexport { init, track };', resolveDir: join(vendor, 'src'), sourcefile: 'plausible.js' },
  bundle: true, minify: true, format: 'iife', globalName: 'evumiUpstream', target: 'es2020', define, write: false });
await writeFile(join(root, 'dist/upstream.js'), '/*! Plausible Analytics tracker v3.2.1 — MIT — see THIRD_PARTY_NOTICES.md */\n'
  + `let instance;export function upstream(){return instance||=(()=>{${upstream.outputFiles[0]!.text}return evumiUpstream})()}\n`);
await copyFile(join(root, 'src/upstream.d.ts'), join(root, 'dist/upstream.d.ts'));
// The mobile entry sends through the same delivery overlay as the browser bundle above, as a
// plain module: no DOM, and none of the upstream capture code.
await build({ entryPoints: [join(root, '../tracker-assets/src/reliable-transport.ts')], outfile: join(root, 'dist/delivery.js'),
  bundle: true, minify: true, format: 'esm', target: 'es2020', banner: { js: '/*! Evumi delivery overlay — MIT */' } });
await copyFile(join(root, 'src/delivery.d.ts'), join(root, 'dist/delivery.d.ts'));
console.log('Built @evumi/tracker: core, React, Next.js App/Pages, TanStack Router, Vue, Electron, Web Vitals, JavaScript errors, Server SDK and React Native');
