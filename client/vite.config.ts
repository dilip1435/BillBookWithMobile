import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// In dev, /api is proxied to the Node server so the HTTP-only session cookie stays same-origin.
// `vite build --mode android` (VITE_LOCAL=true) produces the phone build: no server, the app embeds its own backend.
export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss()],
  base: mode === 'android' ? './' : '/',
  build: mode === 'android' ? { outDir: 'dist-android', chunkSizeWarningLimit: 1500 } : undefined,
  server: {
    port: 5173,
    fs: { allow: ['..'] }, // the phone build imports the shared server services and schema.sql
    proxy: { '/api': { target: 'http://127.0.0.1:4000', changeOrigin: false } },
  },
}));
