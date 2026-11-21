import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { type ServerType, serve } from '@hono/node-server';
import type { LiveResponse } from '@vault-colab/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { bootstrapAdmin, createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { Db } from '../src/db.ts';
import { git } from '../src/git/exec.ts';
import { LiveServer } from '../src/live.ts';

// The service on a real port, as main.ts runs it: Hono answers HTTP and
// Hocuspocus takes the WebSocket upgrades to /live.

let root: string;
let db: Db;
let server: ServerType;
let live: LiveServer;
let base: string;
const tokens: Record<string, string> = {};
const mounts: Record<string, number> = {};
let shareToAnna = 0;
const providers: HocuspocusProvider[] = [];

async function call<T>(who: string | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (who) headers.authorization = `Bearer ${tokens[who]}`;
  const res = await fetch(`http://${base}${path}`, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as T };
}

async function ok<T>(who: string | null, method: string, path: string, body?: unknown): Promise<T> {
  const r = await call<T>(who, method, path, body);
  if (r.status >= 300) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
}

async function login(username: string, password: string, as = username) {
  tokens[as] = (await ok<{ token: string }>(null, 'POST', '/login', { username, password, device_name: as })).token;
}

async function user(username: string) {
  const { token } = await ok<{ token: string }>('admin', 'POST', '/invites');
  await ok(null, 'POST', '/register', {
    invite: token,
    username,
    password: `${username}-password`,
    author_name: username,
  });
  await login(username, `${username}-password`);
}

const b64 = (s: string) => Buffer.from(s).toString('base64');
const liveId = (who: string, mount: string, path: string) =>
  ok<LiveResponse>(who, 'POST', `/mounts/${mounts[mount]}/live`, { path });

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-colab-live-'));
  const config: Config = {
    port: 0,
    dataDir: root,
    dbFile: join(root, 'db.sqlite'),
    clonesDir: join(root, 'clones'),
    masterKey: Buffer.alloc(32, 7),
    publicHost: 'colab.example',
    adminPassword: 'admin-password-123',
    allowLocalRemotes: true,
    fetchIntervalMs: 0,
    backupDir: join(root, 'backup'),
    backupIntervalMs: 0,
    maxFileBytes: 25 * 1024 * 1024,
    rateLimits: { loginsPerMinute: 1000 },
  };
  db = new Db(config.dbFile);
  await bootstrapAdmin(db, config);
  const { app, liveAccess } = createApp(db, config);
  server = await new Promise<ServerType>((resolve) => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
  });
  live = new LiveServer(db, liveAccess);
  live.attach(server);
  base = `127.0.0.1:${(server.address() as AddressInfo).port}`;

  // Marcel owns a repo and shares Projects/Trip with Anna (can edit) and Bob
  // (read only). Eve has a vault of her own and no share.
  await login('admin', 'admin-password-123');
  for (const name of ['marcel', 'anna', 'bob', 'eve']) await user(name);
  const remote = join(root, 'marcel.git');
  await git(['init', '--quiet', '--bare', '--initial-branch=main', remote]);
  const repo = await ok<{ id: number }>('marcel', 'POST', '/repos', { url: remote, auth_kind: 'none' });
  await ok('marcel', 'POST', `/repos/${repo.id}/verify`);
  for (const name of ['marcel', 'anna', 'bob', 'eve']) {
    const vault = await ok<{ id: number }>(name, 'POST', '/vaults', { name: 'Notes' });
    if (name === 'marcel') {
      const v = await ok<{ mounts: { id: number }[] }>(name, 'PUT', `/vaults/${vault.id}/root`, { repo_id: repo.id });
      mounts.marcel = v.mounts[0]!.id;
    } else {
      mounts[`${name}Vault`] = vault.id;
    }
  }
  await ok('marcel', 'POST', `/mounts/${mounts.marcel}/commit`, {
    changes: [
      { op: 'create', path: 'Projects/Trip/Packing.md', content: b64('- tent\n') },
      { op: 'create', path: 'Projects/Trip/Route.md', content: b64('north\n') },
      { op: 'create', path: 'Projects/Trip/map.canvas', content: b64('{}\n') },
      { op: 'create', path: 'Inbox.md', content: b64('private\n') },
    ],
  });
  for (const [name, mode] of [
    ['anna', 'rw'],
    ['bob', 'ro'],
  ] as const) {
    const share = await ok<{ id: number }>('marcel', 'POST', '/shares', {
      repo_id: repo.id,
      path: 'Projects/Trip',
      recipient: name,
      mode,
    });
    if (name === 'anna') shareToAnna = share.id;
    const mount = await ok<{ id: number }>(name, 'POST', `/shares/${share.id}/mounts`, {
      vault_id: mounts[`${name}Vault`],
      name: 'Trip',
    });
    mounts[name] = mount.id;
  }
});

afterAll(async () => {
  for (const p of providers) {
    p.destroy();
    p.configuration.websocketProvider.destroy();
  }
  live.close();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  await rm(root, { recursive: true, force: true });
});

/** A Hocuspocus client as the plugin will be: the session token in the first message. */
function connect(documentId: string, who: string) {
  const websocketProvider = new HocuspocusProviderWebsocket({ url: `ws://${base}/live`, maxAttempts: 1 });
  const document = new Y.Doc();
  let failure: (reason: string) => void = () => {};
  const failed = new Promise<string>((resolve) => {
    failure = resolve;
  });
  const provider = new HocuspocusProvider({
    websocketProvider,
    name: documentId,
    document,
    token: tokens[who] ?? who,
    onAuthenticationFailed: ({ reason }) => failure(reason),
  });
  // A provider on a socket of its own making attaches itself; on a shared one it is attached.
  provider.attach();
  providers.push(provider);
  const synced = new Promise<void>((resolve) => provider.on('synced', () => resolve()));
  return { provider, document, text: document.getText('content'), synced, failed };
}

const until = async (check: () => boolean, ms = 2000) => {
  for (let i = 0; i < ms / 20 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
  return check();
};

describe('live document ids', () => {
  it('are the same for the owner and a recipient, and differ per file', async () => {
    const owner = await liveId('marcel', 'marcel', 'Projects/Trip/Packing.md');
    const recipient = await liveId('anna', 'anna', 'Packing.md');
    expect(owner).toEqual({ id: recipient.id, mode: 'rw' });
    expect((await liveId('bob', 'bob', 'Packing.md')).mode).toBe('ro');
    expect((await liveId('anna', 'anna', 'Route.md')).id).not.toBe(owner.id);
    expect(owner.id).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('are only issued for Markdown notes inside a mount of the caller', async () => {
    const canvas = await call<{ error: string }>('anna', 'POST', `/mounts/${mounts.anna}/live`, { path: 'map.canvas' });
    expect(canvas.status).toBe(400);
    const outside = await call('anna', 'POST', `/mounts/${mounts.anna}/live`, { path: '../Inbox.md' });
    expect(outside.status).toBe(400);
    const foreign = await call('eve', 'POST', `/mounts/${mounts.marcel}/live`, { path: 'Inbox.md' });
    expect(foreign.status).toBe(404);
  });
});

describe('live documents over the WebSocket, next to the API on one port', () => {
  it('sync between the owner and a recipient while the API answers', async () => {
    const { id } = await liveId('marcel', 'marcel', 'Projects/Trip/Packing.md');
    await liveId('anna', 'anna', 'Packing.md');
    const marcel = connect(id, 'marcel');
    const anna = connect(id, 'anna');
    await Promise.all([marcel.synced, anna.synced]);

    marcel.text.insert(0, 'Hello from Marcel\n');
    expect(await until(() => anna.text.toString() === 'Hello from Marcel\n')).toBe(true);
    anna.text.insert(anna.text.length, 'and from Anna\n');
    expect(await until(() => marcel.text.toString() === 'Hello from Marcel\nand from Anna\n')).toBe(true);

    expect((await fetch(`http://${base}/healthz`)).status).toBe(200);
    expect((await call('anna', 'GET', '/me')).status).toBe(200);
  });

  it('drop the writes of a read-only share, which still sees the text', async () => {
    const { id } = await liveId('marcel', 'marcel', 'Projects/Trip/Route.md');
    await liveId('bob', 'bob', 'Route.md');
    const marcel = connect(id, 'marcel');
    const bob = connect(id, 'bob');
    await Promise.all([marcel.synced, bob.synced]);
    marcel.text.insert(0, 'from Marcel\n');
    expect(await until(() => bob.text.toString() === 'from Marcel\n')).toBe(true);
    bob.text.insert(0, 'from Bob\n');
    expect(await until(() => marcel.text.toString().includes('from Bob'), 500)).toBe(false);
  });

  it('refuse an id that was not issued to the user, or for another file', async () => {
    const packing = await liveId('marcel', 'marcel', 'Projects/Trip/Packing.md');
    expect(await connect(packing.id, 'eve').failed).toBe('forbidden');
    const inbox = await liveId('marcel', 'marcel', 'Inbox.md');
    expect(await connect(inbox.id, 'anna').failed).toBeTruthy();
    expect(await connect('made-up-document-id', 'anna').failed).toBeTruthy();
  });

  it('refuse a session that ended or expired, and a token that is no session', async () => {
    const { id } = await liveId('anna', 'anna', 'Packing.md');
    await login('anna', 'anna-password', 'annaEnded');
    await ok('annaEnded', 'POST', '/logout');
    expect(await connect(id, 'annaEnded').failed).toBeTruthy();
    await login('anna', 'anna-password', 'annaStale');
    db.run("UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE device_name = 'annaStale'");
    expect(await connect(id, 'annaStale').failed).toBeTruthy();
    expect(await connect(id, 'not-a-session-token').failed).toBe('unauthenticated');
  });

  it('check the share again on every connection', async () => {
    const { id } = await liveId('anna', 'anna', 'Packing.md');
    await ok('marcel', 'DELETE', `/shares/${shareToAnna}`);
    expect(await connect(id, 'anna').failed).toBeTruthy();
  });

  it('answer 404 to a WebSocket upgrade anywhere but /live', async () => {
    const refused = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`ws://${base}/elsewhere`);
      ws.onopen = () => resolve(false);
      ws.onerror = () => resolve(true);
    });
    expect(refused).toBe(true);
  });
});
