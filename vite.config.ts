import { defineConfig } from 'vite';

// The Worker serves dist/ under /labs/airspace via `assets.base_path` (wrangler.jsonc), so the
// built page asks for /labs/airspace/assets/*. Dev server: `npm run dev:web` serves the same prefix.
export default defineConfig({
  root: 'web',
  base: '/labs/airspace/',
  publicDir: '../site/public',
  // The docs build (site/) runs first and empties dist/; this adds the map beside them.
  build: { outDir: '../dist', emptyOutDir: false, target: 'es2023', sourcemap: true },
  server: { port: 5173, proxy: { '/labs/airspace/api': 'http://localhost:8787' } },
});
