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

// Access over the WebSocket, step 5, with limits small enough to reach.

let root: string;
let db: Db;
let server: ServerType;
let live: LiveServer;
let base: string;
const tokens: Record<string, string> = {};
const mounts: Record<string, number> = {};
const sockets: HocuspocusProviderWebsocket[] = [];

async function api<T>(who: string | null, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`http://${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(who ? { authorization: `Bearer ${tokens[who]}` } : {}) },
    body: body === undefined ? null : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

/** A user with a repo of their own holding `notes`, as a vault root. */
async function userWithNotes(name: string, notes: Record<string, string>) {
  if (name !== 'admin') {
    const { token } = await api<{ token: string }>('admin', 'POST', '/invites');
    await api(null, 'POST', '/register', {
      invite: token,
      username: name,
      password: `${name}-password`,
      author_name: name,
    });
  }
  const password = name === 'admin' ? 'admin-password-123' : `${name}-password`;
  tokens[name] = (
    await api<{ token: string }>(null, 'POST', '/login', { username: name, password, device_name: 'test' })
  ).token;
  const remote = join(root, `${name}.git`);
  await git(['init', '--quiet', '--bare', '--initial-branch=main', remote]);
  const repo = await api<{ id: number }>(name, 'POST', '/repos', { url: remote, auth_kind: 'none' });
  await api(name, 'POST', `/repos/${repo.id}/verify`);
  const vault = await api<{ id: number }>(name, 'POST', '/vaults', { name: 'Notes' });
  mounts[name] = (
    await api<{ mounts: { id: number }[] }>(name, 'PUT', `/vaults/${vault.id}/root`, { repo_id: repo.id })
  ).mounts[0]!.id;
  await api(name, 'POST', `/mounts/${mounts[name]}/changes`, {
    changes: Object.entries(notes).map(([path, text]) => ({
      op: 'create',
      path,
      content: Buffer.from(text).toString('base64'),
    })),
  });
}

const socket = () => {
  const s = new HocuspocusProviderWebsocket({ url: `ws://${base}/live`, maxAttempts: 1 });
  sockets.push(s);
  return s;
};

/** Open one note on a socket; resolves to 'synced', or to the reason it was refused or closed. */
function open(who: string, path: string, on = socket()) {
  const document = new Y.Doc();
  const outcome = (async () => {
    const { id } = await api<LiveResponse>(who, 'POST', `/mounts/${mounts[who]}/live`, { path });
    return new Promise<string>((resolve) => {
      const provider = new HocuspocusProvider({
        websocketProvider: on,
        name: id,
        document,
        token: tokens[who]!,
        onAuthenticationFailed: ({ reason }) => resolve(reason),
        onSynced: () => resolve('synced'),
        onClose: ({ event }) => resolve(event.reason),
      });
      provider.attach();
      closed.set(
        document,
        new Promise((r) => provider.on('close', ({ event }: { event: { reason: string } }) => r(event.reason))),
      );
    });
  })();
  return { document, text: document.getText('content'), outcome };
}
const closed = new WeakMap<Y.Doc, Promise<string>>();

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-colab-limits-'));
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
    workBackupMs: 0,
    autosaveHour: null,
    backupDir: join(root, 'backup'),
    backupIntervalMs: 0,
    maxFileBytes: 25 * 1024 * 1024,
    rateLimits: { loginsPerMinute: 1000 },
  };
  db = new Db(config.dbFile);
  await bootstrapAdmin(db, config);
  const { app, live: backend } = createApp(db, config);
  server = await new Promise<ServerType>((resolve) => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
  });
  live = new LiveServer(db, backend, {
    limits: { documentsPerSocket: 2, socketsPerUser: 3, messagesPerMinute: 30, maxDocumentChars: 100 },
  });
  live.attach(server);
  base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const notes = { 'a.md': 'a\n', 'b.md': 'b\n', 'c.md': 'c\n', 'long.md': 'x'.repeat(150), 'near.md': 'y'.repeat(90) };
  await userWithNotes('admin', notes);
  await userWithNotes('zed', notes);
});

afterAll(async () => {
  for (const s of sockets) s.destroy();
  await live.close();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  await rm(root, { recursive: true, force: true });
});

describe('live limits', () => {
  it('refuse a document past the documents per socket', async () => {
    const shared = socket();
    expect(await open('admin', 'a.md', shared).outcome).toBe('synced');
    expect(await open('admin', 'b.md', shared).outcome).toBe('synced');
    expect(await open('admin', 'c.md', shared).outcome).toBe('too_many_documents');
    // A socket of its own is fine.
    expect(await open('admin', 'c.md').outcome).toBe('synced');
  });

  it("refuse a socket past the user's sockets, and leave other users alone", async () => {
    expect(await open('admin', 'a.md').outcome).toBe('synced');
    expect(await open('admin', 'a.md').outcome).toBe('too_many_connections');
    expect(await open('zed', 'a.md').outcome).toBe('synced');
  });

  it('close a document connection that sends too many messages, and not the others', async () => {
    const fast = open('zed', 'b.md');
    const calm = open('zed', 'b.md');
    expect(await fast.outcome).toBe('synced');
    expect(await calm.outcome).toBe('synced');
    for (let i = 0; i < 40; i++) {
      fast.text.insert(0, `${i}\n`);
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(await closed.get(fast.document)).toBe('rate_limited');
    calm.text.insert(calm.text.length, 'calm\n');
    const arrived = () =>
      [...live.hocuspocus.documents.values()].some((d) => d.getText('content').toString().endsWith('calm\n'));
    for (let i = 0; i < 50 && !arrived(); i++) await new Promise((r) => setTimeout(r, 20));
    expect(
      [...live.hocuspocus.documents.values()].some((d) => d.getText('content').toString().endsWith('calm\n')),
    ).toBe(true);
  });

  it('keep a note over the size cap from going live, and stop a document that grows past it', async () => {
    const tooLong = open('zed', 'long.md');
    expect(await tooLong.outcome).not.toBe('synced');
    const near = open('zed', 'near.md');
    expect(await near.outcome).toBe('synced');
    near.text.insert(0, 'z'.repeat(20));
    await new Promise((r) => setTimeout(r, 100));
    near.text.insert(0, 'more');
    expect(await closed.get(near.document)).toBe('too_large');
  });
});
