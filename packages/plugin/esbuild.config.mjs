import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { build } from 'esbuild';

// `node esbuild.config.mjs` builds for development, with an inline source map.
// `--release` builds the files for a GitHub release: there is no source map,
// and the banner of the bundle contains the version from the manifest.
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
for (const file of ['manifest.json', 'styles.css']) await copyFile(file, `dist/${file}`);
if (release) {
  console.log(`
Release build of ${manifest.id} ${manifest.version} in packages/plugin/dist/.
To publish it:
  1. Run git tag plugin-${manifest.version} && git push origin plugin-${manifest.version}
  2. The push mirror sends the tag to GitHub, where release.yml makes a draft release.
  3. Publish the draft on GitHub. BRAT then offers it to devices.`);
}
