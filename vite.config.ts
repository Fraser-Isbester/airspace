import { defineConfig } from 'vite';

// The Worker serves dist/ under /labs/airspace via `assets.base_path` (wrangler.jsonc), so the
// built page asks for /labs/airspace/assets/*. Dev server: `npm run dev:web` serves the same prefix.
export default defineConfig({
  root: 'web',
  base: '/labs/airspace/',
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    target: 'es2023',
    sourcemap: true,
    // three.js is most of the bytes and changes rarely: its own hashed chunk stays cached
    // (see web/public/_headers) across app-only deploys.
    rolldownOptions: {
      output: { codeSplitting: { groups: [{ name: 'three', test: /node_modules[\\/]three[\\/]/ }] } },
    },
  },
  server: { port: 5173, proxy: { '/labs/airspace/api': 'http://localhost:8787' } },
});
