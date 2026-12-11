import { build } from 'esbuild';
import { evumiTransport } from './transport-plugin';
import { hostedEntry } from './hosted-entry';
import { vitalsAddonBuild } from './vitals-build';
import { errorsAddonBuild } from './errors-build';
import { errorsAddonFile, vitalsAddonFile } from './src/index';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
const root = import.meta.dir;
const manifest = await Bun.file(join(root, 'vendor/manifest.json')).json();
for (const [file, checksum] of Object.entries(manifest.files)) {
  const digest = createHash('sha256').update(await readFile(join(root, 'vendor', file))).digest('hex');
  if (digest !== checksum) throw new Error(`Upstream tracker checksum changed: ${file}`);
}
const pkg = await Bun.file(join(root, 'vendor/package.json')).json();
const flags = ['HASH','OUTBOUND_LINKS','EXCLUSIONS','COMPAT','LOCAL','MANUAL','FILE_DOWNLOADS','PAGEVIEW_PROPS','TAGGED_EVENTS','REVENUE'];
await mkdir(join(root,'public'), { recursive: true });
// Compile checksummed upstream capture with the Evumi delivery transport overlay.
for (let mask = 0; mask < 1 << flags.length; mask++) {
  const active = flags.filter((_, i) => mask & (1 << i));
  const suffix = active.map(f => f.toLowerCase().replaceAll('_','-')).sort().join('.');
  const define = Object.fromEntries([...flags, 'PLAUSIBLE_WEB','PLAUSIBLE_NPM','CONFIG','CUSTOM_PROPERTIES'].map(f => [`COMPILE_${f}`, String(active.includes(f))]));
  define.COMPILE_PLAUSIBLE_LEGACY_VARIANT = 'true';
  define.COMPILE_TRACKER_SCRIPT_VERSION = String(pkg.tracker_script_version);
  await build({ plugins: [evumiTransport], stdin: hostedEntry, outfile: join(root, `public/script${suffix ? `.${suffix}` : ''}.js`), bundle: true, minify: true, format: 'iife', target: 'es2017', define, banner: { js: '/*! Plausible Analytics tracker — MIT — upstream v3.2.1; license: /js/LICENSE */' } });
}
// The web-vitals script flag appends this add-on at serve time (see src/index.ts).
await build({ ...vitalsAddonBuild, outfile: join(root, 'public', vitalsAddonFile) });
// The js-errors script flag appends this add-on the same way.
await build({ ...errorsAddonBuild, outfile: join(root, 'public', errorsAddonFile) });
console.log('Built 1024 Plausible v3.2.1 capture variants with Evumi delivery and the Web Vitals and JavaScript errors add-ons');
