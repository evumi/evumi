import { paraglideVitePlugin } from '@inlang/paraglide-js';
import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';
export default defineConfig({
  ssr: { noExternal: ["@oreo-design/avatar", "nuqs", "react-markdown", "remark-gfm"] },
  server: { proxy: { '/api': process.env.EVUMI_DEV_API_URL || 'http://127.0.0.1:8787', '/js': process.env.EVUMI_DEV_API_URL || 'http://127.0.0.1:8787' } },
  plugins: [paraglideVitePlugin({project:"../../packages/i18n/project.inlang",outdir:"../../packages/i18n/src/paraglide",strategy:["cookie","baseLocale"],cookieName:"evumi-locale",outputStructure:"locale-modules",emitTsDeclarations:true}), tailwindcss(), tanstackStart(), react()],
});
