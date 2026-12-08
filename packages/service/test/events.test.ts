import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ServerType, serve } from '@hono/node-server';
import { EVENTS_PATH, type EventMessage } from '@vault-colab/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrapAdmin, createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { Db } from '../src/db.ts';
import { EventServer } from '../src/events.ts';
import { git } from '../src/git/exec.ts';
import type { RepoManager } from '../src/repos.ts';
import { routeUpgrades } from '../src/upgrades.ts';

// Events (design doc: Events) on a real port: who hears about which change.

let root: string;
let db: Db;
let server: ServerType;
let events: EventServer;
let repos: RepoManager;
let backend: ReturnType<typeof createApp>['live'];
let base: string;
const tokens: Record<string, string> = {};
const mounts: Record<string, number> = {};
let repoId = 0;

const b64 = (s: string) => Buffer.from(s).toString('base64');

async function call<T>(who: string | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (who) headers.authorization = `Bearer ${tokens[who]}`;
  const res = await fetch(`http://${base}${path}`, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await res.text();
  if (res.status >= 300) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
  return (text ? JSON.parse(text) : null) as T;
}

async function sha(who: string, mount: number, path: string): Promise<string> {
  const tree = await call<{ files: { path: string; sha: string }[] }>(who, 'GET', `/mounts/${mount}/tree`);
  return tree.files.find((f) => f.path === path)!.sha;
}

/** An events socket that records what it hears. */
async function listen(token: string) {
  const ws = new WebSocket(`ws://${base}${EVENTS_PATH}`);
  const heard: EventMessage[] = [];
  let closed: { code: number; reason: string } | null = null;
  ws.addEventListener('message', (m) => heard.push(JSON.parse(String(m.data)) as EventMessage));
  ws.addEventListener('close', (e) => {
    closed = { code: e.code, reason: e.reason };
  });
  await new Promise((r) => ws.addEventListener('open', r));
  ws.send(JSON.stringify({ token }));
  const changed = () => heard.filter((m) => m.event === 'changed');
  return { ws, heard, changed, closed: () => closed };
}

const until = async (check: () => boolean, ms = 3000) => {
  for (let i = 0; i < ms / 20 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
  return check();
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-colab-events-'));
  const config: Config = {
    port: 0,
    dataDir: root,
    dbFile: join(root, 'db.sqlite'),
    clonesDir: join(root, 'clones'),
    masterKey: Buffer.alloc(32, 3),
    publicHost: 'colab.example',
    adminPassword: 'admin-password-123',
    allowLocalRemotes: true,
    fetchIntervalMs: 0,
    workBackupMs: 0,
    autosaveHour: null,
    backupDir: join(root, 'backup'),
    backupIntervalMs: 0,
    maxFileBytes: 25 * 1024 * 1024,
    rateLimits: { loginsPerMinute: 1000 },
  };
  db = new Db(config.dbFile);
  await bootstrapAdmin(db, config);
  const created = createApp(db, config);
  repos = created.repos;
  backend = created.live;
  server = await new Promise<ServerType>((resolve) => {
    const s = serve({ fetch: created.app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
  });
  events = new EventServer(db, repos, created.live.onAccessChange, { liveThrottleMs: 2000, authTimeoutMs: 500 });
  routeUpgrades(server, { [EVENTS_PATH]: events.upgrade });
  base = `127.0.0.1:${(server.address() as AddressInfo).port}`;

  const login = async (username: string, password: string, as = username) => {
    tokens[as] = (await call<{ token: string }>(null, 'POST', '/login', { username, password, device_name: as })).token;
  };
  await login('admin', 'admin-password-123');
  for (const name of ['marcel', 'anna', 'eve']) {
    const { token } = await call<{ token: string }>('admin', 'POST', '/invites');
    await call(null, 'POST', '/register', {
      invite: token,
      username: name,
      password: `${name}-password`,
      author_name: name,
    });
    await login(name, `${name}-password`);
  }
  await login('marcel', 'marcel-password', 'marcelPhone');

  // Marcel's repo, Projects/Trip shared with Anna.
  const remote = join(root, 'marcel.git');
  await git(['init', '--quiet', '--bare', '--initial-branch=main', remote]);
  repoId = (await call<{ id: number }>('marcel', 'POST', '/repos', { url: remote, auth_kind: 'none' })).id;
  await call('marcel', 'POST', `/repos/${repoId}/verify`);
  const vault = await call<{ id: number }>('marcel', 'POST', '/vaults', { name: 'Notes' });
  mounts.marcel = (
    await call<{ mounts: { id: number }[] }>('marcel', 'PUT', `/vaults/${vault.id}/root`, { repo_id: repoId })
  ).mounts[0]!.id;
  await call('marcel', 'POST', `/mounts/${mounts.marcel}/changes`, {
    changes: [
      { op: 'create', path: 'Projects/Trip/Packing.md', content: b64('- tent\n') },
      { op: 'create', path: 'Inbox.md', content: b64('private\n') },
    ],
  });
  const share = await call<{ id: number }>('marcel', 'POST', '/shares', {
    repo_id: repoId,
    path: 'Projects/Trip',
    recipient: 'anna',
    mode: 'rw',
  });
  const annaVault = await call<{ id: number }>('anna', 'POST', '/vaults', { name: 'Travel' });
  mounts.anna = (
    await call<{ id: number }>('anna', 'POST', `/shares/${share.id}/mounts`, { vault_id: annaVault.id, name: 'Trip' })
  ).id;
});

afterAll(async () => {
  events.close();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  await rm(root, { recursive: true, force: true });
});

describe('events', () => {
  it("tell every device whose mount reaches a changed path, with the mount's new head", async () => {
    const laptop = await listen(tokens.marcel!);
    const phone = await listen(tokens.marcelPhone!);
    const anna = await listen(tokens.anna!);
    const eve = await listen(tokens.eve!);
    expect(await until(() => [laptop, phone, anna, eve].every((s) => s.heard.length === 1))).toBe(true);
    expect(laptop.heard[0]).toEqual({ event: 'ready' });

    // Anna's change in the shared folder reaches both of Marcel's devices, and her own.
    const { head } = await call<{ head: string }>('anna', 'POST', `/mounts/${mounts.anna}/changes`, {
      changes: [{ op: 'create', path: 'Route.md', content: b64('north\n') }],
    });
    expect(await until(() => laptop.changed().length === 1 && phone.changed().length === 1)).toBe(true);
    expect(laptop.changed()[0]).toEqual({ event: 'changed', mounts: [{ id: mounts.marcel, head }] });
    expect(await until(() => anna.changed().length === 1)).toBe(true);
    expect(anna.changed()[0]).toEqual({ event: 'changed', mounts: [{ id: mounts.anna, head }] });

    // Marcel's change outside the folder: nothing for Anna, nothing ever for Eve.
    await call('marcel', 'POST', `/mounts/${mounts.marcel}/changes`, {
      changes: [
        {
          op: 'update',
          path: 'Inbox.md',
          sha: await sha('marcel', mounts.marcel!, 'Inbox.md'),
          content: b64('mine\n'),
        },
      ],
    });
    expect(await until(() => laptop.changed().length === 2)).toBe(true);
    await sleep(200);
    expect(anna.changed()).toHaveLength(1);
    expect(eve.changed()).toHaveLength(0);
    for (const s of [laptop, phone, anna, eve]) s.ws.close();
  });

  it("hold a live note's writes back, and send them together", async () => {
    const laptop = await listen(tokens.marcel!);
    await until(() => laptop.heard.length === 1);
    const row = repos.row(repoId)!;
    const marcel = (await call<{ user: { id: number } }>('marcel', 'GET', '/me')).user.id;
    for (const text of ['- tent\n- stove\n', '- tent\n- stove\n- map\n']) {
      await repos.stage(
        row,
        [
          {
            op: 'update',
            path: 'Projects/Trip/Packing.md',
            sha: await sha('marcel', mounts.marcel!, 'Projects/Trip/Packing.md'),
            content: new TextEncoder().encode(text),
          },
        ],
        new Map([[marcel, 5]]),
        { live: true },
      );
    }
    // Within the 2 s hold: nothing yet; then one event for both writes.
    expect(laptop.changed()).toHaveLength(0);
    expect(await until(() => laptop.changed().length === 1, 4000)).toBe(true);
    await sleep(2500);
    expect(laptop.changed()).toHaveLength(1);
    laptop.ws.close();
  });

  it('send a live note that is new to the repo at once, and hold back its later writes', async () => {
    const laptop = await listen(tokens.marcel!);
    await until(() => laptop.heard.length === 1);
    const marcel = (await call<{ user: { id: number } }>('marcel', 'GET', '/me')).user.id;
    const typed = new Map([[marcel, 5]]);
    const first = await backend.commit(repoId, 'Projects/Trip/New note.md', null, 'hello\n', typed);
    // Well within the 2 s hold: the others' devices lack the file.
    expect(await until(() => laptop.changed().length === 1, 1000)).toBe(true);
    await backend.commit(repoId, 'Projects/Trip/New note.md', first, 'hello\nmore\n', typed);
    await sleep(500);
    expect(laptop.changed()).toHaveLength(1);
    expect(await until(() => laptop.changed().length === 2, 4000)).toBe(true);
    laptop.ws.close();
  });

  it('close a socket that does not authenticate, and one whose session ends', async () => {
    const stranger = await listen('not a token');
    expect(await until(() => stranger.closed() !== null)).toBe(true);
    expect(stranger.closed()!.code).toBe(4401);

    const silent = new WebSocket(`ws://${base}${EVENTS_PATH}`);
    let code = 0;
    silent.addEventListener('close', (e) => {
      code = e.code;
    });
    expect(await until(() => code !== 0, 2000)).toBe(true);
    expect(code).toBe(4401);

    const phone = await listen(tokens.marcelPhone!);
    await until(() => phone.heard.length === 1);
    await call('marcelPhone', 'POST', '/logout');
    expect(await until(() => phone.closed() !== null)).toBe(true);
    expect(phone.closed()!.code).toBe(4403);
  });
});
