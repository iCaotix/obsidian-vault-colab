// Builds the plugin of step 1 of docs/large-files-plan.md, puts it into a vault
// on this Mac, and waits for the phone. The phone gets the plugin with its next
// sync. The plugin sends and downloads test data here, and its results go to
// dev/spike-large/.
//
//   npm run spike:large -- <vault folder>        build, install, wait
//   npm run spike:large                          only wait, for a plugin that is already installed
//
// PORT and HOST replace the default values. HOST is the address at which the
// phone connects to this Mac.
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { type Progress, report } from './runner.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(HERE, '../../../../dev/spike-large');
const PORT = Number(process.env.PORT ?? 8790);
const MAX_BYTES = 200 * 1024 * 1024;
const MAX_RESULTS_BYTES = 1024 * 1024;

mkdirSync(OUT, { recursive: true });

/**
 * A key in each URL, to prevent use by other persons on the network. The script
 * keeps it, because it is part of the installed plugin.
 */
function key(): string {
  const file = join(OUT, 'key');
  if (!existsSync(file)) writeFileSync(file, randomBytes(12).toString('hex'), { mode: 0o600 });
  return readFileSync(file, 'utf8');
}

function lanAddress(): string {
  if (process.env.HOST) return process.env.HOST;
  const all = Object.entries(networkInterfaces()).flatMap(([name, list]) =>
    (list ?? []).filter((a) => a.family === 'IPv4' && !a.internal).map((a) => ({ name, address: a.address })),
  );
  const found = all.find((a) => a.name.startsWith('en')) ?? all[0];
  if (!found) throw new Error('This Mac has no network address. Set HOST.');
  return found.address;
}

const KEY = key();
const vault = process.argv[2];
if (vault) {
  if (!existsSync(join(vault, '.obsidian'))) {
    console.error(`${vault} is not a vault, because it has no .obsidian folder.`);
    process.exit(1);
  }
  const server = `http://${lanAddress()}:${PORT}/${KEY}`;
  const target = join(vault, '.obsidian/plugins/large-files-spike');
  mkdirSync(target, { recursive: true });
  await build({
    entryPoints: [join(HERE, 'main.ts')],
    bundle: true,
    format: 'cjs',
    target: 'es2022',
    platform: 'browser',
    external: ['obsidian'],
    define: { SERVER: JSON.stringify(server) },
    outfile: join(target, 'main.js'),
  });
  copyFileSync(join(HERE, 'manifest.json'), join(target, 'manifest.json'));
  console.log(`Installed in ${target}`);
  console.log(`The plugin connects to this Mac at http://${lanAddress()}:${PORT}`);
}

const chunk = randomBytes(1024 * 1024);

const server = createServer(async (req, res) => {
  const [, given, route, arg] = (req.url ?? '').split('/');
  const answer = (status: number, body: object = {}) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  try {
    if (given !== KEY) return answer(404);
    if (req.method === 'GET' && route === 'ping') return answer(200, { ok: true });
    if (req.method === 'GET' && route === 'bytes') {
      const size = Number(arg);
      if (!Number.isInteger(size) || size < 0 || size > MAX_BYTES) return answer(400);
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': size });
      for (let left = size; left > 0 && !res.destroyed; left -= chunk.length) {
        if (!res.write(chunk.subarray(0, Math.min(left, chunk.length))))
          await new Promise<void>((go) => {
            const done = () => {
              res.off('drain', done);
              res.off('close', done);
              go();
            };
            res.on('drain', done);
            res.on('close', done);
          });
      }
      res.end();
      return;
    }
    if (req.method === 'POST' && route === 'sink') {
      let received = 0;
      for await (const part of req) {
        received += (part as Buffer).length;
        if (received > MAX_BYTES) return req.destroy();
      }
      return answer(200, { received });
    }
    if (req.method === 'POST' && route === 'results') {
      const parts: Buffer[] = [];
      let size = 0;
      for await (const part of req) {
        size += (part as Buffer).length;
        if (size > MAX_RESULTS_BYTES) return req.destroy();
        parts.push(part as Buffer);
      }
      const progress = JSON.parse(Buffer.concat(parts).toString('utf8')) as Progress;
      const name = String(progress.started).replace(/[^0-9T]/g, '');
      writeFileSync(join(OUT, `results-${name}.json`), `${JSON.stringify(progress, null, 2)}\n`);
      console.log(`\n${report(progress)}`);
      return answer(200);
    }
    return answer(404);
  } catch {
    // The phone closed the connection too early, or sent incorrect data.
    if (!res.headersSent) answer(400);
    else res.destroy();
  }
});
server.listen(PORT, () =>
  console.log(`This script waits for the phone on port ${PORT}. Results go to ${OUT}. To stop, press Ctrl+C.`),
);
