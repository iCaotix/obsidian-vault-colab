import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      // Types-only package; the plugin's Obsidian layer runs against a stub in tests.
      obsidian: fileURLToPath(new URL('./packages/plugin/test/obsidian-stub.ts', import.meta.url)),
    },
  },
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    testTimeout: 30_000,
  },
});
