import type { Plugin } from 'esbuild';
import { join } from 'node:path';
/** Overlay transport without editing the checksummed upstream capture implementation. */
export const evumiTransport: Plugin = {
  name: 'evumi-delivery',
  setup(build) {
    build.onResolve({ filter: /^\.\/networking$/ }, args => {
      if (args.importer.endsWith('/vendor/src/track.js') || args.importer.endsWith('/vendor/src/engagement.js'))
        return { path: join(import.meta.dir, 'src/networking.ts') };
    });
  },
};
