import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncLimits } from '@vault-colab/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { git } from '../../service/src/git/exec.ts';
import { newRemote, peer, rootVault, startService, type TestService, until } from '../../service/test/two-services.ts';
import { ApiClient, type Transport } from '../src/api.ts';
import { LiveManager } from '../src/live/manager.ts';
import { LiveManagers } from '../src/live/managers.ts';
import { type RemoteSession, Services } from '../src/services.ts';
import { mountContexts } from '../src/sync/contexts.ts';
import { SyncEngine } from '../src/sync/engine.ts';
import { EventsClient } from '../src/sync/events.ts';
import type { MountResult } from '../src/sync/types.ts';
import { MemoryFiles, MemoryState } from './memory.ts';

// Federation on the device (docs/federation-plan.md, step 9): Bob logs in
// at jennys-server only, and syncs, saves and edits live a folder Alice
// shares with him from marcels-server, through a session there that his
// plugin gets by itself.

let root: string;
let marcels: TestService;
let jennys: TestService;
let aliceRemote: string;

const transport: Transport = async (req) => {
  const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body ?? null });
  return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
};

/** A device as the plugin is one: home client, routing, engine, live managers; Obsidian left out. */
class Device {
  readonly files = new MemoryFiles();
  readonly state = new MemoryState();
  readonly home: ApiClient;
  readonly sessions: Record<string, RemoteSession> = {};
  readonly services: Services;
  readonly engine: SyncEngine;
  readonly live: LiveManagers;
  readonly username: string;
  vaultId = 0;
  renewals = 0;

  constructor(username: string, url: string, token: string) {
    this.username = username;
    this.home = new ApiClient(url, token, transport);
    this.services = new Services({
      home: this.home,
      transport,
      deviceName: () => `${username}'s laptop`,
      sessions: () => this.sessions,
      save: async () => {},
      renewed: () => this.renewals++,
    });
    this.engine = new SyncEngine(this.files, this.services, this.state, parseYaml);
    this.live = new LiveManagers(
      (service) =>
        new LiveManager({
          serviceUrl: () => (service ? this.sessions[service]!.url : this.home.baseUrl),
          token: () => (service ? (this.sessions[service]?.token ?? null) : this.home.token),
          user: () => ({ name: (service && this.sessions[service]?.username) || username, color: '#36c' }),
          live: (mountId, path) => this.services.live(mountId, path),
        }),
    );
  }

  /** What the plugin's sync does: /me at home, then every mount through its service. */
  async sync(): Promise<MountResult[]> {
    const me = await this.home.me();
    const vault = me.vaults.find((v) => v.id === this.vaultId)!;
    this.services.setVault(vault);
    const contexts = mountContexts(vault, {
      limits: syncLimits(me.limits),
      configDir: '.obsidian',
      pluginDir: '.obsidian/plugins/vault-colab',
      username: this.username,
      renames: [],
    });
    const results: MountResult[] = [];
    for (const ctx of contexts) {
      const r = await this.engine.syncMount(ctx);
      if (r.gone) await this.home.deleteMount(ctx.id);
      results.push(r);
    }
    return results;
  }

  /** What the plugin's Save does: every writable mount with unsaved changes, at its service. */
  async save(): Promise<number> {
    let saved = 0;
    for (const m of await this.services.heads(this.vaultId)) {
      if (m.unsaved > 0) saved += (await this.services.save(m.id)).saved;
    }
    return saved;
  }
}

let alice: Device;
let bob: Device;
let shareId: number;
let bobMount: number;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-colab-plugin-federation-'));
  marcels = await startService(root, 'marcels-server');
  jennys = await startService(root, 'jennys-server');
  await peer(marcels, jennys);

  const aliceToken = await marcels.user('alice');
  aliceRemote = await newRemote(root, 'alice');
  const a = await rootVault(marcels, aliceToken, aliceRemote, 'Alice');
  alice = new Device('alice', marcels.url, aliceToken);
  alice.vaultId = a.vaultId;
  alice.files.set('Projects/Trip/Packing.md', '- tent\n');
  alice.files.set('Inbox.md', 'private\n');
  await alice.sync();
  await alice.save();
  const bobToken = await jennys.user('bob');
  shareId = (
    await marcels.ok<{ id: number }>(aliceToken, 'POST', '/shares', {
      repo_id: a.repoId,
      path: 'Projects/Trip',
      recipient: 'bob@jennys-server',
      mode: 'rw',
    })
  ).id;

  bob = new Device('bob', jennys.url, bobToken);
  bob.vaultId = (await bob.home.createVault('Bob')).id;
  const offer = (await bob.home.me()).remote_offers![0]!;
  bobMount = (await bob.home.mountOffer(offer.id, bob.vaultId, 'Trip')).id;
});

afterAll(async () => {
  alice?.live.closeAll();
  bob?.live.closeAll();
  await marcels?.close();
  await jennys?.close();
  await rm(root, { recursive: true, force: true });
});

describe('a folder from a peer service on the device', () => {
  it('syncs down through a session the plugin gets there by itself', async () => {
    const [r] = await bob.sync();
    expect(r!.pulled).toBe(1);
    expect(bob.files.text('Trip/Packing.md')).toBe('- tent\n');
    expect(bob.files.paths()).toEqual(['Trip/Packing.md']);
    expect(bob.sessions['marcels-server']).toMatchObject({
      url: marcels.url,
      username: 'bob@jennys-server',
      vaultId: expect.any(Number),
    });
    // State is kept under the mount's id at home.
    expect((await bob.state.load(bobMount))?.files['Packing.md']).toBeDefined();
  });

  it('syncs up, and the owner’s save names him', async () => {
    bob.files.set('Trip/Packing.md', '- tent\n- stove\n');
    bob.files.set('Trip/Route.md', 'north\n');
    expect((await bob.sync())[0]!.pushed).toBe(2);
    expect(await bob.services.heads(bob.vaultId)).toEqual([{ id: bobMount, head: expect.any(String), unsaved: 2 }]);
    await alice.sync();
    expect(alice.files.text('Projects/Trip/Route.md')).toBe('north\n');
    expect(await alice.save()).toBe(2);
    const log = (await git(['log', '-1', '--format=%an%n%b', 'main'], { cwd: aliceRemote })).stdout.toString();
    expect(log).toContain('Bob');
  });

  it('gets a new session when the one there ended, without a login', async () => {
    const before = bob.renewals;
    marcels.db.run("DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE username = 'bob@jennys-server')");
    alice.files.set('Projects/Trip/Packing.md', '- tent\n- stove\n- map\n');
    await alice.sync();
    await bob.sync();
    expect(bob.files.text('Trip/Packing.md')).toBe('- tent\n- stove\n- map\n');
    expect(bob.renewals).toBe(before + 1);
  });

  it('hears of changes there on that service’s events, by the mount’s id at home', async () => {
    const heard: number[] = [];
    const events = new EventsClient({
      serviceUrl: () => bob.sessions['marcels-server']!.url,
      token: () => bob.sessions['marcels-server']!.token,
      changed: (mounts) => {
        for (const m of mounts) {
          const id = bob.services.homeId('marcels-server', m.id);
          if (id !== undefined) heard.push(id);
        }
      },
      connected: () => {},
    });
    events.start();
    try {
      expect(await until(() => events.connected)).toBe(true);
      alice.files.set('Projects/Trip/Route.md', 'north, then east\n');
      await alice.sync();
      expect(await until(() => heard.includes(bobMount))).toBe(true);
    } finally {
      events.stop();
    }
  });

  it('is live with the owner, with his name from home at his cursor', async () => {
    await bob.sync();
    const a = await alice.live
      .get('')
      .open((await alice.home.me()).vaults[0]!.mounts[0]!.id, 'Projects/Trip/Packing.md', 'Projects/Trip/Packing.md');
    const b = await bob.live.get('marcels-server').open(bobMount, 'Packing.md', 'Trip/Packing.md');
    expect(b.text.toString()).toBe(a.text.toString());
    b.text.insert(b.text.length, '- rope\n');
    expect(await until(() => a.text.toString().endsWith('- rope\n'))).toBe(true);
    expect(await until(() => a.others().includes('bob@jennys-server'))).toBe(true);
    expect(bob.live.find('Trip/Packing.md')).toBe(b);
    bob.live.release(b);
    alice.live.release(a);
  });

  it('leaves the device when the owner stops sharing', async () => {
    const aliceToken = alice.home.token!;
    await marcels.ok(aliceToken, 'DELETE', `/shares/${shareId}`);
    const [r] = await bob.sync();
    expect(r!.gone).toBe(true);
    expect(bob.files.paths()).toEqual([]);
    expect((await bob.home.me()).vaults[0]!.mounts).toEqual([]);
  });
});
