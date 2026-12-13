import { mkdtemp } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ServerType, serve } from '@hono/node-server';
import { EVENTS_PATH } from '@vault-colab/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrapAdmin, createApp } from '../../service/src/app.ts';
import type { Config } from '../../service/src/config.ts';
import { Db } from '../../service/src/db.ts';
import { EventServer } from '../../service/src/events.ts';
import { git } from '../../service/src/git/exec.ts';
import { routeUpgrades } from '../../service/src/upgrades.ts';
import { removeRoot } from '../../service/test/service.ts';
import { ApiClient, type Transport } from '../src/api.ts';
import { EventsClient, eventsUrl } from '../src/sync/events.ts';

// The events client of the plugin against the service on a real port (design doc: Events).

let root: string;
let db: Db;
let app: ReturnType<typeof createApp>;
let server: ServerType;
let events: EventServer;
let port = 0;

const transport: Transport = async (req) => {
  const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body ?? null });
  return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
};
const base = () => `http://127.0.0.1:${port}`;
const alice = new ApiClient('', null, transport);
const bob = new ApiClient('', null, transport);
const mounts = { alice: 0, bob: 0 };

async function startService(): Promise<void> {
  server = await new Promise<ServerType>((resolve) => {
    const s = serve({ fetch: app.app.fetch, port, hostname: '127.0.0.1' }, () => resolve(s));
  });
  port = (server.address() as AddressInfo).port;
  events = new EventServer(db, app.repos, app.live.onAccessChange);
  routeUpgrades(server, { [EVENTS_PATH]: events.upgrade });
}

async function stopService(): Promise<void> {
  events.close();
  await new Promise((resolve) => {
    server.close(resolve);
    if ('closeAllConnections' in server) server.closeAllConnections();
  });
}

const until = async (check: () => boolean, ms = 3000) => {
  for (let i = 0; i < ms / 20 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
  return check();
};

function client(api: ApiClient) {
  const heard: { id: number; head: string | null }[][] = [];
  const states: boolean[] = [];
  const c = new EventsClient({
    serviceUrl: base,
    token: () => api.token,
    changed: (m) => heard.push(m),
    connected: (up) => states.push(up),
  });
  return { c, heard, states };
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-colab-plugin-events-'));
  const config: Config = {
    port: 0,
    dataDir: root,
    dbFile: join(root, 'db.sqlite'),
    clonesDir: join(root, 'clones'),
    masterKey: Buffer.alloc(32, 4),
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
  app = createApp(db, config);
  await startService();
  const admin = new ApiClient(base(), null, transport);
  admin.token = (await admin.login('admin', 'admin-password-123', 'test')).token;
  for (const [api, name] of [
    [alice, 'alice'],
    [bob, 'bob'],
  ] as const) {
    const invite = (await admin.createInvite()).token;
    await admin.register({ invite, username: name, password: `${name}-password`, author_name: name });
    api.baseUrl = base();
    api.token = (await api.login(name, `${name}-password`, 'test')).token;
  }
  const remote = join(root, 'alice.git');
  await git(['init', '--quiet', '--bare', '--initial-branch=main', remote]);
  const repo = await alice.createRepo({ url: remote, branch: 'main', auth_kind: 'none' });
  await alice.verifyRepo(repo.id);
  const vault = await alice.createVault('Alice');
  mounts.alice = (await alice.setRoot(vault.id, repo.id)).mounts[0]!.id;
  await alice.changes(mounts.alice, {
    changes: [{ op: 'create', path: 'Projects/Trip/Packing.md', content: btoa('- tent\n') }],
  });
  const share = await alice.createShare(repo.id, 'Projects/Trip', 'bob', 'rw');
  mounts.bob = (await bob.mountShare(share.id, (await bob.createVault('Bob')).id, 'Trip')).id;
});

afterAll(async () => {
  await stopService();
  db.close();
  await removeRoot(root);
});

describe('the events client', () => {
  it('makes the events URL from the service URL', () => {
    expect(eventsUrl('http://localhost:8787')).toBe('ws://localhost:8787/events');
    expect(eventsUrl('https://colab.example/base/')).toBe('wss://colab.example/base/events');
  });

  it('gets a change of a different device, with the mount and its new head', async () => {
    const a = client(alice);
    a.c.start();
    expect(await until(() => a.c.connected)).toBe(true);
    const { head } = await bob.changes(mounts.bob, {
      changes: [{ op: 'create', path: 'Route.md', content: btoa('north\n') }],
    });
    expect(await until(() => a.heard.length === 1)).toBe(true);
    expect(a.heard[0]).toEqual([{ id: mounts.alice, head }]);
    a.c.stop();
    expect(a.states).toEqual([true, false]);
  });

  it('connects again after the service restarts, and stops fully when the session ends', async () => {
    const a = client(alice);
    a.c.start();
    expect(await until(() => a.c.connected)).toBe(true);
    await stopService();
    expect(await until(() => !a.c.connected)).toBe(true);
    await startService();
    // The first retry comes after 2 seconds.
    expect(await until(() => a.c.connected, 5000)).toBe(true);

    await alice.logout();
    expect(await until(() => !a.c.connected)).toBe(true);
    await new Promise((r) => setTimeout(r, 2500));
    expect(a.c.connected).toBe(false);
    expect(a.states).toEqual([true, false, true, false]);
    a.c.stop();
  });
});
