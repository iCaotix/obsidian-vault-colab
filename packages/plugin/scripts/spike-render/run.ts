// Builds the web page render test and puts it, with its test notes, into vaults.
//
//   npm run spike:render -- <vault folder>...
//
// The notes go to "Render test/" in each vault. In Obsidian, enable the plugin
// "Web page render test", and use "Share as web page (test)" in the menu of a note or a
// folder. The files go to .obsidian/plugins/render-spike/out/.
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const HERE = dirname(fileURLToPath(import.meta.url));
const vaults = process.argv.slice(2);
if (vaults.length === 0) {
  console.error('Give one or more vault folders.');
  process.exit(1);
}
for (const vault of vaults) {
  if (!existsSync(join(vault, '.obsidian'))) {
    console.error(`${vault} is not a vault, because it has no .obsidian folder.`);
    process.exit(1);
  }
  const target = join(vault, '.obsidian/plugins/render-spike');
  mkdirSync(target, { recursive: true });
  await build({
    entryPoints: [join(HERE, 'main.ts')],
    bundle: true,
    format: 'cjs',
    target: 'es2022',
    platform: 'browser',
    external: ['obsidian'],
    outfile: join(target, 'main.js'),
  });
  cpSync(join(HERE, 'manifest.json'), join(target, 'manifest.json'));
  cpSync(join(HERE, 'notes'), join(vault, 'Render test'), { recursive: true });
  console.log(`Installed in ${target}, with the notes in ${join(vault, 'Render test')}`);
}
