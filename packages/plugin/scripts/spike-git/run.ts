// Builds the Git spike, puts it into a vault on this Mac, and waits for the
// phone. The phone gets the plugin with its next sync. The plugin clones and
// pushes here, and its results go to dev/spike-git/.
//
//   npm run spike:git -- <vault folder>        build, install, wait
//   npm run spike:git                          only wait, for a plugin that is already installed
//   npm run spike:git -- --here                run the tests in Node on this Mac, without Obsidian
//   HOST_URL=... HOST_USER=... HOST_TOKEN=... npm run spike:git -- --here
//                                              in Node, against a Git host
//
// PORT and HOST replace the default values. HOST is the address at which the
// phone connects to this Mac.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, type Plugin } from 'esbuild';
import { report, runTests } from '../spike-large/runner.ts';
import { logTo, startServer } from './server.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(HERE, '../../../../dev/spike-git');
const PORT = Number(process.env.PORT ?? 8791);
mkdirSync(OUT, { recursive: true });

function lanAddress(): string {
  if (process.env.HOST) return process.env.HOST;
  const all = Object.entries(networkInterfaces()).flatMap(([name, list]) =>
    (list ?? []).filter((a) => a.family === 'IPv4' && !a.internal).map((a) => ({ name, address: a.address })),
  );
  const found = all.find((a) => a.name.startsWith('en')) ?? all[0];
  if (!found) throw new Error('This Mac has no network address. Set HOST.');
  return found.address;
}

/**
 * wasm-git tries to use Node or XMLHttpRequest. In Obsidian, it must do
 * neither (RequestUrlXhr in libraries.ts). If a text is not in its code, a new
 * version is different, and the build stops.
 */
const wasmGitForObsidian: Plugin = {
  name: 'wasm-git',
  setup(b) {
    b.onLoad({ filter: /lg2_async\.js$/ }, ({ path }) => {
      let code = readFileSync(path, 'utf8');
      const replace = (from: string, to: string) => {
        if (!code.includes(from)) throw new Error(`wasm-git does not contain "${from}"`);
        code = code.replaceAll(from, to);
      };
      replace('globalThis.process?.versions?.node&&globalThis.process?.type!="renderer"', 'false');
      replace('new XMLHttpRequest', 'new globalThis.__spikeXhr');
      replace('import.meta.url', '"https://vault-colab.invalid/"');
      return { contents: code, loader: 'js' };
    });
  },
};

const bundle = (entry: string, outfile: string, format: 'cjs' | 'esm', server: string) =>
  build({
    entryPoints: [join(HERE, entry)],
    bundle: true,
    format,
    target: 'es2022',
    platform: 'browser',
    external: ['obsidian', 'node:zlib', 'node:module', 'node:fs', 'node:worker_threads'],
    loader: { '.wasm': 'binary' },
    inject: [join(HERE, 'buffer-shim.ts')],
    define: { SERVER: JSON.stringify(server), global: 'globalThis' },
    plugins: [wasmGitForObsidian],
    minify: true,
    outfile,
    logLevel: 'warning',
  });

const argument = process.argv[2];
const log = logTo(join(OUT, 'server.log'));
if (argument && argument !== '--here' && !existsSync(join(argument, '.obsidian'))) {
  console.error(`${argument} is not a vault, because it has no .obsidian folder.`);
  process.exit(1);
}
const { server, key } = await startServer(OUT, PORT, log);

if (argument === '--here') {
  await bundle('here.ts', join(OUT, 'here.mjs'), 'esm', `http://127.0.0.1:${PORT}/${key}`);
  const { here } = (await import(pathToFileURL(join(OUT, 'here.mjs')).href)) as typeof import('./here.ts');
  let saved: Parameters<typeof report>[0] | null = null;
  const only = process.argv.slice(3);
  const { HOST_URL: url, HOST_USER: username = '', HOST_TOKEN: token = '' } = process.env;
  const list = here(join(OUT, 'here'), url ? { url, username, token } : undefined).filter(
    (t) => only.length === 0 || only.includes(t.id),
  );
  const store = {
    load: async () => saved,
    save: async (p: typeof saved) => {
      saved = p;
    },
  };
  const progress = await runTests(list, store, (t) => console.log(t));
  console.log(`\n${report(progress)}`);
  server.close();
  process.exit(progress.results.every((r) => r.outcome === 'ok') ? 0 : 1);
}
if (argument) {
  const target = join(argument, '.obsidian/plugins/git-spike');
  mkdirSync(target, { recursive: true });
  await bundle('main.ts', join(target, 'main.js'), 'cjs', `http://${lanAddress()}:${PORT}/${key}`);
  copyFileSync(join(HERE, 'manifest.json'), join(target, 'manifest.json'));
  log(`Installed in ${target}`);
  log(`The plugin connects to this Mac at http://${lanAddress()}:${PORT}`);
}
log(`This script waits for the phone on port ${PORT}. Results go to ${OUT}. To stop, press Ctrl+C.`);
