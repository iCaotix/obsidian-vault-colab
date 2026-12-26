import { mkdtemp } from 'node:fs/promises';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ServerType, serve } from '@hono/node-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrapAdmin, createApp } from '../../service/src/app.ts';
import type { Config } from '../../service/src/config.ts';
import { Db } from '../../service/src/db.ts';
import { git } from '../../service/src/git/exec.ts';
import { LiveServer } from '../../service/src/live.ts';
import { removeRoot } from '../../service/test/service.ts';
import { ApiClient, type Transport } from '../src/api.ts';
import { bringIn } from '../src/live/bring-in.ts';
import { type EndReason, LiveManager, type LiveNote } from '../src/live/manager.ts';
import { LiveManagers } from '../src/live/managers.ts';

// The live notes of the plugin against the real service on a real port, without
// Obsidian.

let root: string;
let db: Db;
let app: ReturnType<typeof createApp>;
let server: ServerType;
let live: LiveServer;
let base = '';
/** The TCP connections of the service, to end them without a shutdown. */
const connections = new Set<Socket>();

const transport: Transport = async (req) => {
  const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body ?? null });
  return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
};

class Device {
  readonly api = new ApiClient('', null, transport);
  readonly manager: LiveManager;
  readonly ended: [string, EndReason][] = [];
  readonly username: string;

  constructor(username: string) {
    this.username = username;
    this.manager = new LiveManager({
      serviceUrl: () => base,
      token: () => this.api.token,
      user: () => ({ name: username, color: '#c33' }),
      live: (mountId, path) => this.api.live(mountId, path),
      ended: (note, reason) => this.ended.push([note.path, reason]),
    });
  }

  async login() {
    this.api.baseUrl = base;
    this.api.token = (await this.api.login(this.username, `${this.username}-password`, 'test')).token;
  }
}

const alice = new Device('alice');
const bob = new Device('bob');
const mounts = { alice: 0, bob: 0 };
let shareId = 0;
let remote = '';

async function startService(): Promise<void> {
  server = await new Promise<ServerType>((resolve) => {
    const s = serve({ fetch: app.app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
  });
  server.on('connection', (socket: Socket) => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
  });
  live = new LiveServer(db, app.live, { debounceMs: 200, maxDebounceMs: 2000 });
  live.attach(server);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  alice.api.baseUrl = base;
  bob.api.baseUrl = base;
}

async function stopService(): Promise<void> {
  await live.close();
  await new Promise((resolve) => {
    server.close(resolve);
    if ('closeAllConnections' in server) server.closeAllConnections();
  });
}

/** As a crash or a lost network: the service gets nothing that is still on the way. */
const cutConnections = () => {
  for (const socket of connections) socket.destroy();
};

const until = async (check: () => boolean, ms = 3000) => {
  for (let i = 0; i < ms / 20 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
  return check();
};

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-collab-plugin-live-'));
  const config: Config = {
    port: 0,
    dataDir: root,
    dbFile: join(root, 'db.sqlite'),
    clonesDir: join(root, 'clones'),
    masterKey: Buffer.alloc(32, 7),
    publicHost: 'collab.example',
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

  const admin = new ApiClient(base, null, transport);
  admin.token = (await admin.login('admin', 'admin-password-123', 'test')).token;
  for (const d of [alice, bob]) {
    const invite = (await admin.createInvite()).token;
    await admin.register({ invite, username: d.username, password: `${d.username}-password`, author_name: d.username });
    await d.login();
  }
  remote = join(root, 'alice.git');
  await git(['init', '--quiet', '--bare', '--initial-branch=main', remote]);
  const repo = await alice.api.createRepo({ url: remote, branch: 'main', auth_kind: 'none' });
  await alice.api.verifyRepo(repo.id);
  const vault = await alice.api.createVault('Alice');
  mounts.alice = (await alice.api.setRoot(vault.id, repo.id)).mounts[0]!.id;
  await alice.api.changes(mounts.alice, {
    changes: [{ op: 'create', path: 'Projects/Trip/Packing.md', content: btoa('- tent\n') }],
  });
  shareId = (await alice.api.createShare(repo.id, 'Projects/Trip', 'bob', 'rw')).id;
  const bobVault = await bob.api.createVault('Bob');
  mounts.bob = (await bob.api.mountShare(shareId, bobVault.id, 'Trip')).id;
});

afterAll(async () => {
  alice.manager.closeAll();
  bob.manager.closeAll();
  await stopService();
  db.close();
  await removeRoot(root);
});

describe('live notes on the device', () => {
  let a: LiveNote;
  let b: LiveNote;

  it('connect the owner and a recipient to one note, with awareness', async () => {
    a = await alice.manager.open(mounts.alice, 'Projects/Trip/Packing.md', 'Projects/Trip/Packing.md');
    b = await bob.manager.open(mounts.bob, 'Packing.md', 'Trip/Packing.md');
    expect(b.text.toString()).toBe('- tent\n');
    a.text.insert(a.text.length, '- stove\n');
    expect(await until(() => b.text.toString() === '- tent\n- stove\n')).toBe(true);
    expect(await until(() => b.others().includes('alice'))).toBe(true);
    expect(bob.manager.find('Trip/Packing.md')).toBe(b);
    // A second editor of the same note shares it.
    expect(await bob.manager.open(mounts.bob, 'Packing.md', 'Trip/Packing.md')).toBe(b);
    bob.manager.release(b);
    expect(b.ended).toBeNull();
  });

  it('change when a share becomes read-only', async () => {
    await alice.api.setShareMode(shareId, 'ro');
    expect(await until(() => b.mode === 'ro')).toBe(true);
    await alice.api.setShareMode(shareId, 'rw');
    expect(await until(() => b.mode === 'rw')).toBe(true);
  });

  it('end all the notes as offline when the connection is lost, and open new ones after that', async () => {
    await stopService();
    expect(await until(() => a.ended === 'offline' && b.ended === 'offline')).toBe(true);
    expect(bob.ended).toContainEqual(['Trip/Packing.md', 'offline']);
    await startService();
    // The service committed the edit from before the stop when it closed, and the new document starts from Git.
    b = await bob.manager.open(mounts.bob, 'Packing.md', 'Trip/Packing.md');
    a = await alice.manager.open(mounts.alice, 'Projects/Trip/Packing.md', 'Projects/Trip/Packing.md');
    expect(b.text.toString()).toBe('- tent\n- stove\n');
    expect(b.ydoc).not.toBe(a.ydoc);
  });

  it('close the connection after a long time in the background, thus all the notes start again', async () => {
    const managers = new LiveManagers(() => bob.manager);
    managers.get('');
    const woken: (string | null)[] = [];
    const stop = managers.onWake(() => woken.push(b.ended));
    managers.wake(false);
    expect(await until(() => woken.length === 1)).toBe(true);
    expect(b.ended).toBeNull();
    managers.wake(true);
    expect(await until(() => woken.length === 2)).toBe(true);
    // The editors bind again after their note ended.
    expect(woken[1]).toBe('offline');
    stop();
    b = await bob.manager.open(mounts.bob, 'Packing.md', 'Trip/Packing.md');
    expect(b.text.toString()).toBe(a.text.toString());
  });

  it('end a note as gone when it is deleted in Git', async () => {
    const tree = await alice.api.tree(mounts.alice);
    const sha = tree.files.find((f) => f.path === 'Projects/Trip/Packing.md')!.sha;
    // Bob has the note open. Because of a second file, the shared folder is not empty.
    await alice.api.changes(mounts.alice, {
      changes: [
        { op: 'create', path: 'Projects/Trip/Route.md', content: btoa('north\n') },
        { op: 'delete', path: 'Projects/Trip/Packing.md', sha },
      ],
    });
    expect(await until(() => b.ended === 'gone')).toBe(true);
    expect(bob.ended).toContainEqual(['Trip/Packing.md', 'gone']);
  });

  it('end a note as revoked when the share stops', async () => {
    const route = await bob.manager.open(mounts.bob, 'Route.md', 'Trip/Route.md');
    await alice.api.deleteShare(shareId);
    expect(await until(() => route.ended === 'revoked')).toBe(true);
  });
});

describe('offline edits', () => {
  const phone = new Device('alice');

  /** The service confirmed all that the device sent. */
  const settled = (note: LiveNote) => until(() => note.provider.unsyncedChanges === 0);

  it('go into the live note as edits of the device, together with the live edits', async () => {
    await phone.login();
    await alice.api.changes(mounts.alice, {
      changes: [{ op: 'create', path: 'List.md', content: btoa('one\ntwo\nthree\n') }],
    });
    const laptop = await alice.manager.open(mounts.alice, 'List.md', 'List.md');
    laptop.text.insert(0, 'live on the laptop\n');

    // The phone was offline. Its file has a change against the last Sync now.
    const onPhone = await phone.manager.open(mounts.alice, 'List.md', 'List.md');
    expect(await until(() => onPhone.text.toString().startsWith('live on the laptop'))).toBe(true);
    const merged = bringIn(onPhone.text, 'one\ntwo\nthree\n', 'one\ntwo\nthree, edited offline\n');
    expect(merged).toBe('live on the laptop\none\ntwo\nthree, edited offline\n');
    expect(await until(() => laptop.text.toString() === merged)).toBe(true);

    phone.manager.release(onPhone);
    alice.manager.release(laptop);
    // The text is in the working copy of the service, for the next sync of all the devices.
    let inWork = '';
    for (let i = 0; i < 50 && inWork !== merged; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const file = (await alice.api.tree(mounts.alice)).files.find((f) => f.path === 'List.md')!;
      inWork = new TextDecoder().decode(await alice.api.blob(mounts.alice, file.sha));
    }
    expect(inWork).toBe(merged);
  });

  it('keep the last text that the service received fully, as the base after a lost connection', async () => {
    const note = await phone.manager.open(mounts.alice, 'List.md', 'List.md');
    note.text.insert(note.text.length, 'four\n');
    expect(await until(() => note.synced === note.text.toString() && note.synced.endsWith('four\n'))).toBe(true);
    phone.manager.release(note);
  });

  it('keep an edit that the service did not confirm before the connection stopped', async () => {
    const note = await phone.manager.open(mounts.alice, 'List.md', 'List.md');
    expect(await settled(note)).toBe(true);
    const before = note.text.toString();
    note.text.insert(note.text.length, 'pasted\n');
    cutConnections();
    expect(await until(() => note.ended === 'offline')).toBe(true);
    expect(note.synced).toBe(before);

    // As the editor does it at the new connection.
    const again = await phone.manager.open(mounts.alice, 'List.md', 'List.md');
    expect(again.text.toString()).toBe(before);
    expect(bringIn(again.text, note.synced, `${before}pasted\n`)).toBe(`${before}pasted\n`);
    expect(await until(() => again.synced === `${before}pasted\n`)).toBe(true);
    phone.manager.release(again);
  });

  it('do not count a part of the own text, which the service did not confirm, as an edit of a different user', async () => {
    const note = await phone.manager.open(mounts.alice, 'List.md', 'List.md');
    expect(await settled(note)).toBe(true);
    const before = note.text.toString();
    // The answers of the service do not come any more.
    for (const word of ['only ', 'one ', 'line']) note.text.insert(note.text.length, word);
    expect(note.synced).toBe(before);
    expect(note.baseFor(`${before}only one `)).toBe(`${before}only one `);
    expect(note.baseFor(`${before}only two `)).toBe(before);
    expect(await settled(note)).toBe(true);
    expect(note.synced).toBe(`${before}only one line`);
    expect(note.baseFor(`${before}only one `)).toBe(`${before}only one line`);
    phone.manager.release(note);
  });

  it('tell when the service has the last edits, or that the connection stopped before that', async () => {
    const note = await phone.manager.open(mounts.alice, 'List.md', 'List.md');
    expect(await settled(note)).toBe(true);
    expect(note.whenConfirmed(3000)).toBeNull();
    const before = note.text.toString();
    note.text.insert(note.text.length, 'x');
    expect(await note.whenConfirmed(3000)).toBe(true);
    note.text.delete(before.length, 1);
    expect(await note.whenConfirmed(3000)).toBe(true);
    note.text.insert(before.length, 'lost');
    const lost = note.whenConfirmed(3000);
    cutConnections();
    expect(await lost).toBe(false);
  });

  it('keep an edit that was not confirmed when the user closed the note', async () => {
    const note = await phone.manager.open(mounts.alice, 'List.md', 'List.md');
    expect(await settled(note)).toBe(true);
    const before = note.text.toString();
    note.text.insert(note.text.length, 'last words\n');
    phone.manager.release(note);
    cutConnections();
    expect(note.ended).toBe('closed');
    // The editor stores this text as the base of the note.
    expect(note.synced).toBe(before);
  });
});
