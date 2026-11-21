import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { type ServerType, serve } from '@hono/node-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { bootstrapAdmin, createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { Db } from '../src/db.ts';
import { LiveServer } from '../src/live.ts';

// The service on a real port, as main.ts runs it: Hono answers HTTP and
// Hocuspocus takes the WebSocket upgrades to /live.

let root: string;
let db: Db;
let server: ServerType;
let live: LiveServer;
let base: string;
let token: string;
const providers: HocuspocusProvider[] = [];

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
  };
  db = new Db(config.dbFile);
  await bootstrapAdmin(db, config);
  const { app } = createApp(db, config);
  server = await new Promise<ServerType>((resolve) => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
  });
  live = new LiveServer(db);
  live.attach(server);
  base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await fetch(`http://${base}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin-password-123', device_name: 'live test' }),
  });
  token = ((await login.json()) as { token: string }).token;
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

/** A Hocuspocus client as the plugin will be: its own socket, the token in the first message. */
function connect(name: string, withToken: string) {
  const websocketProvider = new HocuspocusProviderWebsocket({ url: `ws://${base}/live`, maxAttempts: 1 });
  const document = new Y.Doc();
  const failed = new Promise<string>((resolve) => {
    const provider = new HocuspocusProvider({
      websocketProvider,
      name,
      document,
      token: withToken,
      onAuthenticationFailed: ({ reason }) => resolve(reason),
    });
    providers.push(provider);
    // A provider on a socket of its own making attaches itself; on a shared one it is attached.
    provider.attach();
  });
  const provider = providers.at(-1)!;
  const synced = new Promise<void>((resolve) => provider.on('synced', () => resolve()));
  return { provider, document, text: document.getText('content'), synced, failed };
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
  return check();
};

describe('live documents next to the API, on one port', () => {
  it('syncs a Yjs document between two clients while the API answers', async () => {
    const alice = connect('spike', token);
    const bob = connect('spike', token);
    await Promise.all([alice.synced, bob.synced]);

    alice.text.insert(0, 'Hello from Alice\n');
    expect(await until(() => bob.text.toString() === 'Hello from Alice\n')).toBe(true);
    bob.text.insert(bob.text.length, 'and from Bob\n');
    expect(await until(() => alice.text.toString() === 'Hello from Alice\nand from Bob\n')).toBe(true);

    expect((await fetch(`http://${base}/healthz`)).status).toBe(200);
    const me = await fetch(`http://${base}/me`, { headers: { authorization: `Bearer ${token}` } });
    expect(me.status).toBe(200);
  });

  it('refuses a connection without a valid session', async () => {
    const stranger = connect('spike', 'not-a-session-token');
    expect(await stranger.failed).toBeTruthy();
    expect(stranger.text.toString()).toBe('');
  });

  it('answers 404 to a WebSocket upgrade anywhere but /live', async () => {
    const closed = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`ws://${base}/elsewhere`);
      ws.onopen = () => resolve(false);
      ws.onerror = () => resolve(true);
    });
    expect(closed).toBe(true);
  });
});
