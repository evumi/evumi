import { paraglideVitePlugin } from '@inlang/paraglide-js';
import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

function clientManualChunks(id: string) {
  if (!id.includes('node_modules')) return undefined;
  if (
    id.includes('/node_modules/react/') ||
    id.includes('/node_modules/react-dom/') ||
    id.includes('/node_modules/scheduler/')
  ) {
    return 'vendor-react';
  }
  if (id.includes('/node_modules/@tanstack/react-table/') || id.includes('/node_modules/@tanstack/table-core/')) {
    return 'vendor-table';
  }
  return undefined;
}

export default defineConfig({
  ssr: { noExternal: ["@oreo-design/avatar", "nuqs", "react-markdown", "remark-gfm"] },
  server: { proxy: { '/api': process.env.EVUMI_DEV_API_URL || 'http://127.0.0.1:8787', '/js': process.env.EVUMI_DEV_API_URL || 'http://127.0.0.1:8787' } },
  environments: {
    client: {
      build: {
        rollupOptions: {
          treeshake: {
            moduleSideEffects(id) {
              if (id.includes('/packages/shared/src/')) return false;
              return true;
            },
          },
          output: {
            manualChunks: clientManualChunks,
          },
        },
      },
    },
  },
  plugins: [paraglideVitePlugin({project:"../../packages/i18n/project.inlang",outdir:"../../packages/i18n/src/paraglide",strategy:["cookie","baseLocale"],cookieName:"evumi-locale",outputStructure:"locale-modules",emitTsDeclarations:true}), tailwindcss(), tanstackStart(), react()],
});
