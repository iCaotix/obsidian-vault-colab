import { copyFile, mkdir } from 'node:fs/promises';
import { build } from 'esbuild';

await mkdir('dist', { recursive: true });
await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  format: 'cjs',
  target: 'es2022',
  platform: 'browser',
  outfile: 'dist/main.js',
  external: ['obsidian', 'electron', '@codemirror/*', '@lezer/*'],
  sourcemap: 'inline',
  logLevel: 'info',
});
await copyFile('manifest.json', 'dist/manifest.json');
