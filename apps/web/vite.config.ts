import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';
export default defineConfig({
  server: { proxy: { '/api': 'http://127.0.0.1:8787', '/js': 'http://127.0.0.1:8787' } },
  plugins: [tailwindcss(), tanstackStart(), react()],
});
