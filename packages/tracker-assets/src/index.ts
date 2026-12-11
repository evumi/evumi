import { resolve } from 'node:path';
import trackerPackage from '../../tracker/package.json';
export const trackerPackageFilename=`evumi-tracker-${trackerPackage.version}.tgz`;
export const trackerPackagePath=resolve(import.meta.dir,'../public',trackerPackageFilename);
const root = resolve(import.meta.dir, '..');
const allowed = new Set(['hash','outbound-links','exclusions','compat','local','manual','file-downloads','pageview-props','tagged-events','revenue']);
/**
 * Flags that are not compiled capture variants. Each names one script appended after the
 * variant when the hosted script is served, so a new add-on never doubles the 1024 variants.
 */
export const vitalsAddonFile = 'vitals.js';
export const errorsAddonFile = 'errors.js';
const addons = new Map([['web-vitals', vitalsAddonFile], ['js-errors', errorsAddonFile]]);
/** The files that make up a hosted script, in order: one capture variant, then its add-ons. */
export function trackerAssetFiles(name: string): string[] | null {
  if (name === 'LICENSE') return [resolve(root, 'vendor/npm_package/LICENSE.md')];
  const match = /^(?:script|plausible)((?:\.[a-z-]+)*)\.js$/.exec(name);
  if (!match) return null;
  const flags = match[1]!.split('.').filter(Boolean);
  if (flags.some(f => !allowed.has(f) && !addons.has(f)) || new Set(flags).size !== flags.length) return null;
  const variant = flags.filter(f => allowed.has(f)).sort();
  return [
    resolve(root, 'public', `script${variant.length ? '.' + variant.join('.') : ''}.js`),
    ...flags.filter(f => addons.has(f)).sort().map(f => resolve(root, 'public', addons.get(f)!)),
  ];
}
