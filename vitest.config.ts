import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      // This package contains only types. In tests, the Obsidian layer of the plugin uses a stub.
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
        // The plugin uses the native base64 and hex functions of Uint8Array where
        // a runtime has them.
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
