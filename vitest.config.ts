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
    testTimeout: 30_000,
    projects: [
      {
        extends: true,
        test: {
          name: 'default',
          include: ['packages/*/test/**/*.test.ts'],
          setupFiles: ['packages/plugin/test/without-native-encoding.ts'],
        },
      },
      {
        // The plugin's sync with Uint8Array's own base64 and hex, as on
        // Obsidian 1.15's runtimes (see the setup file for Node 24).
        extends: true,
        test: {
          name: 'native-encoding',
          include: ['packages/plugin/test/**/*.test.ts', 'packages/shared/test/**/*.test.ts'],
          setupFiles: ['packages/plugin/test/with-native-encoding.ts'],
        },
      },
    ],
  },
});
