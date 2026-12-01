import { build } from 'esbuild';
import fs from 'node:fs';

// Bundle the Electron main process together with the Express server into one CommonJS file, so the packaged
// app needs no node_modules. node:sqlite is a Node built-in; puppeteer is lazy-loaded by the server and never
// used here (Electron prints PDFs with its own Chromium), so both stay external.
fs.mkdirSync('dist', { recursive: true });
await build({
  entryPoints: ['src/main.ts'],
  outfile: 'dist/main.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['electron', 'puppeteer'],
  define: { 'import.meta.url': '__importMetaUrl' },
  banner: { js: "const __importMetaUrl = require('node:url').pathToFileURL(__filename).href;" },
  logLevel: 'info',
});
// connection.ts reads schema.sql next to the running file.
fs.copyFileSync('../server/src/db/schema.sql', 'dist/schema.sql');
fs.copyFileSync('build/icon.png', 'dist/icon.png'); // window/taskbar icon
