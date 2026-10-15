import { resolve } from 'node:path';
import trackerPackage from '../../tracker/package.json';
export const trackerPackageFilename=`evumi-tracker-${trackerPackage.version}.tgz`;
export const trackerPackagePath=resolve(import.meta.dir,'../public',trackerPackageFilename);
const root = resolve(import.meta.dir, '..');
const allowed = new Set(['hash','outbound-links','exclusions','compat','local','manual','file-downloads','pageview-props','tagged-events','revenue']);
export function trackerAsset(name: string): string | null {
  if (name === 'LICENSE') return resolve(root, 'vendor/npm_package/LICENSE.md');
  const match = /^(?:script|plausible)((?:\.[a-z-]+)*)\.js$/.exec(name);
  if (!match) return null;
  const flags = match[1]!.split('.').filter(Boolean);
  if (flags.some(f => !allowed.has(f)) || new Set(flags).size !== flags.length) return null;
  return resolve(root, 'public', `script${flags.length ? '.' + flags.sort().join('.') : ''}.js`);
}
