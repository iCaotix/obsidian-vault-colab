import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { type LiveResponse, parseConflictPath } from '@vault-collab/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { git } from '../src/git/exec.ts';
import { removeRoot } from './service.ts';

// The service runs as its own process. The test stops it with SIGKILL during an
// edit, before its pause ends.

let root: string;
let remote: string;
let base: string;
let port = 0;
let service: ChildProcess | null = null;
let token = '';
let mount = 0;
let log = '';
const masterKey = Buffer.alloc(32, 9).toString('base64');

async function start() {
  service = spawn(process.execPath, ['packages/service/src/main.ts'], {
    env: {
      ...process.env,
      PORT: String(port),
      NO_COLOR: '1',
      VAULT_COLLAB_DATA_DIR: join(root, 'data'),
      VAULT_COLLAB_MASTER_KEY: masterKey,
      VAULT_COLLAB_ADMIN_PASSWORD: 'admin-password-123',
      VAULT_COLLAB_ALLOW_LOCAL_REMOTES: '1',
      VAULT_COLLAB_FETCH_INTERVAL_MS: '0',
      VAULT_COLLAB_BACKUP_INTERVAL_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  service.stdout!.on('data', (d) => (log += d));
  service.stderr!.on('data', (d) => (log += d));
  for (let i = 0; i < 100; i++) {
    if (
      await fetch(`${base}/healthz`).then(
        (r) => r.ok,
        () => false,
      )
    )
      return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`the service did not start:\n${log}`);
}

async function kill() {
  const exited = new Promise((resolve) => service!.once('exit', resolve));
  service!.kill('SIGKILL');
  await exited;
  service = null;
}

async function api<T>(method: string, path: string, body?: unknown, auth = token): Promise<T> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
    body: body === undefined ? null : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

/** Resolves when the second editor sees the edit of the first. Thus the service has the edit. */
async function typeIntoPlan(text: string) {
  const { id } = await api<LiveResponse>('POST', `/mounts/${mount}/live`, { path: 'Plan.md' });
  const clients = [0, 1].map(() => {
    const websocketProvider = new HocuspocusProviderWebsocket({ url: `${base.replace('http', 'ws')}/live` });
    const document = new Y.Doc();
    const provider = new HocuspocusProvider({ websocketProvider, name: id, document, token });
    provider.attach();
    const synced = new Promise<void>((resolve) => provider.on('synced', () => resolve()));
    return { provider, websocketProvider, text: document.getText('content'), synced };
  });
  await Promise.all(clients.map((c) => c.synced));
  const [a, b] = clients as [(typeof clients)[0], (typeof clients)[0]];
  a.text.insert(a.text.length, text);
  for (let i = 0; i < 100 && !b.text.toString().endsWith(text); i++) await new Promise((r) => setTimeout(r, 20));
  expect(b.text.toString().endsWith(text)).toBe(true);
  return () => {
    for (const c of clients) {
      c.provider.destroy();
      c.websocketProvider.destroy();
    }
  };
}

const inGit = async (path: string) =>
  (
    await git(['show', `main:${path}`], { cwd: remote }).catch(() => ({ stdout: Buffer.from('<missing>') }))
  ).stdout.toString();

const workFiles = async () =>
  (await api<{ files: { path: string; sha: string }[] }>('GET', `/mounts/${mount}/tree`)).files;

/** The file in the working copy, saved or not saved. */
const inWork = async (path: string) => {
  const file = (await workFiles()).find((f) => f.path === path);
  if (!file) return '<missing>';
  return (
    await fetch(`${base}/mounts/${mount}/blob/${file.sha}`, { headers: { authorization: `Bearer ${token}` } })
  ).text();
};

async function untilInWork(path: string, check: (text: string) => boolean) {
  for (let i = 0; i < 100 && !check(await inWork(path)); i++) await new Promise((r) => setTimeout(r, 100));
  return inWork(path);
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-collab-crash-'));
  port = await new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
  base = `http://127.0.0.1:${port}`;
  await start();

  const admin = (
    await api<{ token: string }>(
      'POST',
      '/login',
      { username: 'admin', password: 'admin-password-123', device_name: 'test' },
      '',
    )
  ).token;
  const invite = (await api<{ token: string }>('POST', '/invites', undefined, admin)).token;
  await api(
    'POST',
    '/register',
    { invite, username: 'marcel', password: 'marcel-password', author_name: 'Marcel' },
    '',
  );
  token = (
    await api<{ token: string }>(
      'POST',
      '/login',
      { username: 'marcel', password: 'marcel-password', device_name: 'test' },
      '',
    )
  ).token;
  remote = join(root, 'marcel.git');
  await git(['init', '--quiet', '--bare', '--initial-branch=main', remote]);
  const repo = await api<{ id: number }>('POST', '/repos', { url: remote, auth_kind: 'none' });
  await api('POST', `/repos/${repo.id}/verify`);
  const vault = await api<{ id: number }>('POST', '/vaults', { name: 'Notes' });
  mount = (await api<{ mounts: { id: number }[] }>('PUT', `/vaults/${vault.id}/root`, { repo_id: repo.id })).mounts[0]!
    .id;
  await api('POST', `/mounts/${mount}/changes`, {
    changes: [{ op: 'create', path: 'Plan.md', content: Buffer.from('one\ntwo\n').toString('base64') }],
  });
  await api('POST', `/mounts/${mount}/save`);
}, 60_000);

afterAll(async () => {
  if (service) await kill();
  await removeRoot(root);
});

describe('a service that is stopped during a live edit', () => {
  it('writes the edit into the working copy when it starts again', async () => {
    const leave = await typeIntoPlan('typed before the crash\n');
    await kill();
    leave();
    expect(await inGit('Plan.md')).toBe('one\ntwo\n');

    await start();
    expect(await untilInWork('Plan.md', (t) => t.includes('crash'))).toBe('one\ntwo\ntyped before the crash\n');
    await api('POST', `/mounts/${mount}/save`);
    const author = (await git(['log', '-1', '--format=%an|%s', 'main'], { cwd: remote })).stdout.toString().trim();
    expect(author).toBe('Marcel|marcel: saved 1 file via Vault Collab');
  });

  it('keeps the edit as a conflict copy when the file changed in Git at the same time', async () => {
    const leave = await typeIntoPlan('typed before the second crash\n');
    await kill();
    leave();

    // A different Git client changes the note while the service is stopped.
    const clone = join(root, 'outside');
    await git(['clone', '--quiet', remote, clone]);
    const env = { GIT_AUTHOR_NAME: 'O', GIT_AUTHOR_EMAIL: 'o@x', GIT_COMMITTER_NAME: 'O', GIT_COMMITTER_EMAIL: 'o@x' };
    await writeFile(join(clone, 'Plan.md'), `${await readFile(join(clone, 'Plan.md'), 'utf8')}from outside\n`);
    await git(['commit', '--quiet', '-am', 'outside'], { cwd: clone, env });
    await git(['push', '--quiet', 'origin', 'main'], { cwd: clone });

    await start();
    const isCopy = (path: string) => parseConflictPath(path)?.original === 'Plan.md';
    let copy: string | undefined;
    for (let i = 0; i < 100 && !copy; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, 100));
      copy = (await workFiles()).find((f) => isCopy(f.path))?.path;
    }
    expect(parseConflictPath(copy!)?.username).toBe('marcel');
    expect(await inWork(copy!)).toBe('one\ntwo\ntyped before the crash\ntyped before the second crash\n');
    expect(await inWork('Plan.md')).toBe('one\ntwo\ntyped before the crash\nfrom outside\n');
  });
});
