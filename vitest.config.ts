import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// One test directory per package family so parallel packages never share a file:
//   test/shared/  pure shared/ code and the fixture checks       (node)
//   test/worker/  Worker, loader, sources, normalizers           (workerd via the Workers pool)
//   test/web/     scene, renderers, data client, UI              (jsdom)
// New raw fixtures go in test/fixtures/raw/<source>-<what>.<ext> (new files only; never edit an existing one),
// normalized expectations in test/fixtures/pieces/<pieceId>.json. Asset serving is checked with `wrangler dev`, not here:
// the pool config (test/wrangler.test.jsonc) omits assets and tests pass a stub ASSETS binding.
export default defineConfig({
  test: {
    projects: [
      { test: { name: 'shared', environment: 'node', include: ['test/shared/**/*.test.ts'] } },
      {
        plugins: [cloudflareTest({ wrangler: { configPath: './test/wrangler.test.jsonc' } })],
        test: { name: 'worker', include: ['test/worker/**/*.test.ts'] },
      },
      { test: { name: 'web', environment: 'jsdom', include: ['test/web/**/*.test.ts'] } },
    ],
  },
});
