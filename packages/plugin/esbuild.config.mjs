import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { build } from 'esbuild';

// `node esbuild.config.mjs` builds for development, with an inline source map.
// `--release` builds what goes into a Gitea release: no source map, and the
// manifest's version stamped into the bundle's banner.
const release = process.argv.includes('--release');
const manifest = JSON.parse(await readFile('manifest.json', 'utf8'));

await mkdir('dist', { recursive: true });
await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  format: 'cjs',
  target: 'es2022',
  platform: 'browser',
  outfile: 'dist/main.js',
  external: ['obsidian', 'electron', '@codemirror/*', '@lezer/*'],
  sourcemap: release ? false : 'inline',
  banner: {
    js: `/* ${manifest.name} ${manifest.version}${release ? '' : ' (development build)'}. License: AGPL-3.0-only. */`,
  },
  logLevel: 'info',
});
await copyFile('manifest.json', 'dist/manifest.json');
if (release) {
  console.log(`
Release build of ${manifest.id} ${manifest.version} in packages/plugin/dist/.
To publish it:
  1. git tag plugin-${manifest.version} && git push origin plugin-${manifest.version}
  2. On Gitea, create a release from that tag and attach dist/main.js and dist/manifest.json.
Devices install it by copying both files into <vault>/.obsidian/plugins/${manifest.id}/.`);
}
