import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { expect, it } from 'vitest';

const src = fileURLToPath(new URL('../src', import.meta.url));

// docs/design/development.md, Code layout of the plugin.
it('the engines in sync/ and live/ do not use Obsidian, also not through a different file', async () => {
  const files = await Promise.all(
    ['sync', 'live'].map(async (d) => (await readdir(join(src, d))).map((f) => join(d, f))),
  );
  const { metafile } = await build({
    absWorkingDir: src,
    entryPoints: files.flat(),
    bundle: true,
    write: false,
    metafile: true,
    outdir: 'out',
    format: 'esm',
    external: ['obsidian', '@codemirror/*'],
    logLevel: 'silent',
  });
  const users = Object.entries(metafile.inputs).filter(([, { imports }]) => imports.some((i) => i.path === 'obsidian'));
  expect(users.map(([file]) => file)).toEqual([]);
});
