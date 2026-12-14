import { resolve } from 'node:path';
import trackerPackage from '../../tracker/package.json';
export const trackerPackageFilename=`evumi-tracker-${trackerPackage.version}.tgz`;
export const trackerPackagePath=resolve(import.meta.dir,'../public',trackerPackageFilename);
const root = resolve(import.meta.dir, '..');
const allowed = new Set(['hash','outbound-links','exclusions','compat','local','manual','file-downloads','pageview-props','tagged-events','revenue']);
/**
 * Add-ons appended to every hosted capture script at serve time so sites can toggle them
 * via `data-js-errors` / `data-web-vitals` attributes without changing the script filename,
 * while legacy `.js-errors.` / `.web-vitals.` filenames keep working seamlessly.
 */
export const vitalsAddonFile = 'vitals.js';
export const errorsAddonFile = 'errors.js';
const addons = new Map([['web-vitals', vitalsAddonFile], ['js-errors', errorsAddonFile]]);
const allAddonFiles = [errorsAddonFile, vitalsAddonFile];

function parseScriptFlags(name: string): string[] | null {
  const match = /^(?:script|plausible)((?:\.[a-z-]+)*)\.js$/.exec(name);
  if (!match) return null;
  const flags = match[1]!.split('.').filter(Boolean);
  if (flags.some(f => !allowed.has(f) && !addons.has(f)) || new Set(flags).size !== flags.length) return null;
  return flags;
}

/** Legacy add-on flags explicitly present on a hosted script name (e.g. `script.js-errors.js`). */
export function trackerScriptExplicitFlags(name: string): string[] {
  const flags = parseScriptFlags(name);
  return flags ? flags.filter(f => addons.has(f)).sort() : [];
}

/** The files that make up a hosted script, in order: one capture variant, then the built-in add-ons. */
export function trackerAssetFiles(name: string): string[] | null {
  if (name === 'LICENSE') return [resolve(root, 'vendor/npm_package/LICENSE.md')];
  const flags = parseScriptFlags(name);
  if (!flags) return null;
  const variant = flags.filter(f => allowed.has(f)).sort();
  return [
    resolve(root, 'public', `script${variant.length ? '.' + variant.join('.') : ''}.js`),
    ...allAddonFiles.map(file => resolve(root, 'public', file)),
  ];
}
