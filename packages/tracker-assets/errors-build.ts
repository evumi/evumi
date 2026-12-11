import type { BuildOptions } from 'esbuild';
import { join } from 'node:path';
/** One file for every capture variant: served appended (src/index.ts), never compiled into the 1024 variants. */
export const errorsAddonBuild: BuildOptions = {
  entryPoints: [join(import.meta.dir, 'src/errors-addon.ts')],
  bundle: true, minify: true, format: 'iife', target: 'es2017',
  banner: { js: '/*! Evumi JavaScript errors add-on — MIT */' },
};
