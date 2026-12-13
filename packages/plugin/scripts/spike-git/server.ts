// The Mac side of the Git spike: real git repos behind git-http-backend, the
// HTTP server of git. The device clones and pushes here. The server also makes
// sure that git accepts the pushed commits, and stores the results.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { type Progress, report } from '../spike-large/runner.ts';

const MIB = 1024 * 1024;
const MAX_BYTES = 200 * MIB;
const MAX_RESULTS_BYTES = MIB;

interface Fixture {
  notes: number;
  attachments: number;
  commits: number;
}
/** `small` has the size of a new vault. `vault` has the size at which Obsidian Git crashes on phones. */
const FIXTURES: Record<string, Fixture> = {
  small: { notes: 300, attachments: 0, commits: 5 },
  // For the large files. In a different repo, because wasm-git always downloads all the branches.
  files: { notes: 300, attachments: 0, commits: 5 },
  vault: { notes: 5000, attachments: 40, commits: 100 },
};

function git(args: string[], input?: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const [out, err]: [Buffer[], Buffer[]] = [[], []];
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0
        ? resolve(Buffer.concat(out).toString())
        : reject(new Error(`git ${args.slice(0, 4).join(' ')}: ${Buffer.concat(err).toString().trim()}`)),
    );
    child.stdin.end(input);
  });
}

const WORDS = 'vault note link graph canvas river mountain weather coffee train garden music letter window'.split(' ');
const text = (bytes: number) => {
  let out = '';
  while (out.length < bytes)
    out += `${WORDS[Math.floor(Math.random() * WORDS.length)]}${Math.random() < 0.1 ? '\n' : ' '}`;
  return out;
};

async function makeFixture(dir: string, f: Fixture): Promise<void> {
  await git(['init', '--quiet', '--bare', '--initial-branch=main', dir]);
  const config: [string, string][] = [
    ['http.receivepack', 'true'],
    ['uploadpack.allowFilter', 'true'],
    // GitHub, GitLab and Gitea also permit a request for one object.
    ['uploadpack.allowAnySHA1InWant', 'true'],
    // The same strict check as on large hosts.
    ['receive.fsckObjects', 'true'],
    ['receive.autogc', 'false'],
  ];
  for (const [key, value] of config) await git(['-C', dir, 'config', key, value]);
  const parts: Buffer[] = [];
  const data = (b: Buffer) => parts.push(Buffer.from(`data ${b.length}\n`), b, Buffer.from('\n'));
  const commit = (n: number) => {
    parts.push(
      Buffer.from(
        `commit refs/heads/main\ncommitter Marcel <marcel@example.invalid> ${1_780_000_000 + n * 3600} +0000\n`,
      ),
    );
    data(Buffer.from(`Save ${n}`));
  };
  const file = (path: string, content: Buffer) => {
    parts.push(Buffer.from(`M 100644 inline ${path}\n`));
    data(content);
  };
  const path = (i: number) => `Notes/Folder ${i % 40}/Note ${i}.md`;
  commit(0);
  for (let i = 0; i < f.notes; i++) file(path(i), Buffer.from(text(500 + Math.random() * 4000)));
  for (let i = 0; i < f.attachments; i++) file(`Attachments/Photo ${i}.jpg`, randomBytes(MIB));
  for (let n = 1; n < f.commits; n++) {
    commit(n);
    for (let i = 0; i < 10; i++) file(path(Math.floor(Math.random() * f.notes)), Buffer.from(text(2500)));
  }
  await git(['-C', dir, 'fast-import', '--quiet'], Buffer.concat(parts));
  await git(['-C', dir, 'repack', '-adq']);
}

export interface SpikeServer {
  server: Server;
  key: string;
}

export async function startServer(out: string, port: number, log: (text: string) => void): Promise<SpikeServer> {
  const root = join(out, 'repos');
  mkdirSync(root, { recursive: true });
  /** A key in each URL, to prevent use by other persons on the network. It is part of the installed plugin. */
  const keyFile = join(out, 'key');
  if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(12).toString('hex'), { mode: 0o600 });
  const key = readFileSync(keyFile, 'utf8');
  for (const [name, fixture] of Object.entries(FIXTURES)) {
    const dir = join(root, `${name}.git`);
    if (!existsSync(dir)) {
      log(`Making the test repo ${name}...`);
      await makeFixture(dir, fixture);
      continue;
    }
    // The branches of runs that stopped too early, and their files.
    const old = (await git(['-C', dir, 'for-each-ref', '--format=%(refname)', 'refs/heads/t-*']))
      .split('\n')
      .filter(Boolean);
    for (const ref of old) await git(['-C', dir, 'update-ref', '-d', ref]);
    await git(['-C', dir, 'prune', '--expire=now']);
  }
  const backend = join((await git(['--exec-path'])).trim(), 'git-http-backend');
  const chunk = randomBytes(MIB);

  /** The repo in a URL, only from the list of the test repos. */
  const repoDir = (name: string | undefined) => (name && name in FIXTURES ? join(root, `${name}.git`) : null);
  const branchOf = (name: string | undefined) => (name && /^[a-z0-9-]{1,60}$/.test(name) ? `refs/heads/${name}` : null);

  const smartHttp = (req: IncomingMessage, res: ServerResponse, path: string, query: string) => {
    const cgi = spawn(backend, [], {
      env: {
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: '1',
        REMOTE_USER: 'spike',
        REQUEST_METHOD: req.method ?? 'GET',
        PATH_INFO: path,
        QUERY_STRING: query,
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '',
        GIT_PROTOCOL: String(req.headers['git-protocol'] ?? ''),
      },
    });
    req.pipe(cgi.stdin);
    cgi.stdin.on('error', () => {});
    cgi.stderr.on('data', (d: Buffer) => log(`git: ${d.toString().trim()}`));
    let head: Buffer | null = Buffer.alloc(0);
    cgi.stdout.on('data', (d: Buffer) => {
      if (!head) {
        if (!res.write(d)) {
          cgi.stdout.pause();
          res.once('drain', () => cgi.stdout.resume());
        }
        return;
      }
      head = Buffer.concat([head, d]);
      const split = head.indexOf('\r\n\r\n');
      if (split < 0) return;
      let status = 200;
      const headers: Record<string, string> = {};
      for (const l of head.subarray(0, split).toString().split('\r\n')) {
        const at = l.indexOf(':');
        const value = l.slice(at + 1).trim();
        if (l.slice(0, at).toLowerCase() === 'status') status = Number.parseInt(value, 10);
        else headers[l.slice(0, at)] = value;
      }
      res.writeHead(status, headers);
      res.write(head.subarray(split + 4));
      head = null;
    });
    cgi.on('close', () => res.end());
    res.on('close', () => cgi.kill());
  };

  const sink = async (req: IncomingMessage): Promise<number | null> => {
    let received = 0;
    for await (const part of req) {
      received += (part as Buffer).length;
      if (received > MAX_BYTES) return null;
    }
    return received;
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://mac');
    const [, given, route, a, b] = url.pathname.split('/').map(decodeURIComponent);
    const answer = (status: number, body: object = {}) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    try {
      if (given !== key) return answer(404);
      if (route === 'ping') return answer(200, { ok: true });
      if (route === 'git') {
        if (!repoDir(a?.replace(/\.git$/, '')) || url.pathname.includes('..')) return answer(404);
        return smartHttp(req, res, decodeURIComponent(url.pathname).slice(`/${key}/git`.length), url.search.slice(1));
      }
      // As a Git host that permits requests from a web page, for `fetch` without requestUrl.
      if (route === 'cors') {
        res.setHeader('access-control-allow-origin', '*');
        res.setHeader('access-control-allow-headers', '*');
        res.setHeader('access-control-allow-private-network', 'true');
        if (req.method === 'OPTIONS') return answer(204);
        if (a === 'sink') return answer(200, { received: await sink(req) });
        const size = Number(b);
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
        return void res.end();
      }
      // What git itself tells about a pushed branch, as a check of the client.
      if (route === 'check') {
        const [dir, ref] = [repoDir(a), branchOf(b)];
        if (!dir || !ref) return answer(400);
        const g = (...args: string[]) => git(['-C', dir, ...args]);
        const commit = (await g('rev-parse', '--verify', ref)).trim();
        await g('fsck', '--no-dangling', '--no-progress', commit);
        const changed = (await g('diff', '--name-status', '--no-renames', 'main', ref)).split('\n').filter(Boolean);
        const largest = changed.length === 1 ? changed[0]!.split('\t')[1]! : null;
        const found = {
          commit,
          author: (await g('log', '-1', '--format=%an', ref)).trim(),
          changed: changed.length,
          parents: Number((await g('rev-list', '--count', `main..${ref}`)).trim()),
          blob: largest && (await g('rev-parse', `${ref}:${largest}`)).trim(),
        };
        // The branch is not necessary after the check. The next clone must not contain it.
        await g('update-ref', '-d', ref);
        return answer(200, found);
      }
      // A branch for the test to push to, at the same commit as main. A save also goes to an existing branch.
      if (route === 'branch') {
        const [dir, ref] = [repoDir(a), branchOf(b)];
        if (!dir || !ref) return answer(400);
        await git(['-C', dir, 'update-ref', ref, 'refs/heads/main']);
        return answer(200);
      }
      // A push from a different Git client, between two steps of the device.
      if (route === 'outside') {
        const [dir, ref] = [repoDir(a), branchOf(b)];
        if (!dir || !ref) return answer(400);
        const input = Buffer.from(
          `commit ${ref}\ncommitter Desktop <desktop@example.invalid> ${Math.floor(Date.now() / 1000)} +0000\ndata 7\nOutside\nfrom ${ref}^0\nM 100644 inline Outside.md\ndata 17\nFrom the desktop.\n\n`,
        );
        await git(['-C', dir, 'fast-import', '--quiet', '--force'], input);
        return answer(200);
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
        writeFileSync(join(out, `results-${name}.json`), `${JSON.stringify(progress, null, 2)}\n`);
        const last = progress.running ? `running ${progress.running.id}` : report(progress).split('\n').at(-1)!;
        log(`${name}: ${last}`);
        return answer(200);
      }
      return answer(404);
    } catch (e) {
      log(`${req.method} ${route}: ${e instanceof Error ? e.message : String(e)}`);
      if (!res.headersSent) answer(500, { error: e instanceof Error ? e.message : String(e) });
      else res.destroy();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, resolve);
  });
  return { server, key };
}

/** A log on the screen and in a file. */
export function logTo(file: string): (text: string) => void {
  const stream = createWriteStream(file, { flags: 'a' });
  return (line) => {
    console.log(line);
    stream.write(`${new Date().toISOString()} ${line}\n`);
  };
}
