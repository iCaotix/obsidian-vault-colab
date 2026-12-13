import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { commitChanges } from '../src/git/commit.ts';
import { GitError, git } from '../src/git/exec.ts';
import { BareRepo } from '../src/git/repo.ts';

// HTTPS repos authenticate with a username and a token (design doc:
// Credentials). Here, the host is git-http-backend, the HTTP server of git,
// with basic authentication that accepts one token. The fine-grained tokens of
// GitHub and the access tokens of Gitea operate in the same way. The test does
// not use TLS, because the Authorization header with the token is the same.

const USER = 'vault-colab';
const TOKEN = 'token-for-one-repo';

let root: string;
let server: Server;
let url: string;
/** The Authorization header of all the requests that the host received. */
const seen: (string | undefined)[] = [];

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-colab-https-'));
  await git(['init', '--quiet', '--bare', '--initial-branch=main', join(root, 'notes.git')]);
  const backend = join((await git(['--exec-path'])).stdout.toString().trim(), 'git-http-backend');
  const expected = `Basic ${Buffer.from(`${USER}:${TOKEN}`).toString('base64')}`;

  server = createServer((req, res) => {
    seen.push(req.headers.authorization);
    if (req.headers.authorization !== expected) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="git"' }).end();
      return;
    }
    const target = new URL(req.url ?? '/', 'http://host');
    // git-http-backend as a CGI program.
    const cgi = spawn(backend, [], {
      env: {
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: '1',
        REMOTE_USER: USER,
        REQUEST_METHOD: req.method ?? 'GET',
        PATH_INFO: decodeURIComponent(target.pathname),
        QUERY_STRING: target.search.slice(1),
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '',
        GIT_PROTOCOL: String(req.headers['git-protocol'] ?? ''),
      },
    });
    req.pipe(cgi.stdin);
    const out: Buffer[] = [];
    cgi.stdout.on('data', (d: Buffer) => out.push(d));
    cgi.on('close', () => {
      const all = Buffer.concat(out);
      const split = all.indexOf('\r\n\r\n');
      const headers: Record<string, string> = {};
      let status = 200;
      for (const line of all.subarray(0, split).toString().split('\r\n')) {
        const [name, ...rest] = line.split(':');
        const value = rest.join(':').trim();
        if (name!.toLowerCase() === 'status') status = Number.parseInt(value, 10);
        else headers[name!] = value;
      }
      res.writeHead(status, headers).end(all.subarray(split + 4));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/notes.git`;
}, 30_000);

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true });
});

const enc = new TextEncoder();
const author = { name: 'Anna', email: 'anna@users.noreply.example' };
const committer = { name: 'Vault Colab', email: 'noreply@example' };

describe('a repo that uses HTTPS with a token', () => {
  it('clones, commits, pushes and fetches with the token on all requests', async () => {
    const auth = { kind: 'https' as const, username: USER, token: TOKEN };
    const repo = await BareRepo.clone(url, join(root, 'service.git'), 'main', auth);
    await repo.probePush('refs/vault-colab/probe');
    const head = await commitChanges(repo, {
      changes: [{ op: 'create', path: 'Inbox.md', content: enc.encode('over https\n') }],
      author,
      committer,
      message: 'Initial import',
    });
    expect(await repo.fetch()).toBe(head);
    const onHost = await git(['show', 'main:Inbox.md'], { cwd: join(root, 'notes.git') });
    expect(onHost.stdout.toString()).toBe('over https\n');
    expect(seen.length).toBeGreaterThan(4);
    expect(seen.every((h) => h === seen[0])).toBe(true);
  });

  it('stops quickly with an incorrect token, does not prompt, and does not show the token in the error', async () => {
    const wrong = { kind: 'https' as const, username: USER, token: 'not-the-token' };
    const error = await BareRepo.clone(url, join(root, 'refused.git'), 'main', wrong).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitError);
    expect((error as GitError).message).toMatch(/401|Authentication failed|could not read Username/i);
    expect((error as GitError).message).not.toContain('not-the-token');
    expect(url).not.toContain(TOKEN);
  });
});
