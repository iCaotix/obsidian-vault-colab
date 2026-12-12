import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { bootstrapAdmin, createApp } from '../../service/src/app.ts';
import { Db } from '../../service/src/db.ts';
import { git } from '../../service/src/git/exec.ts';
import { ApiClient, type Transport } from '../src/api.ts';
import { AdapterFiles, AdapterState } from '../src/obsidian/adapters.ts';
import { mountContexts } from '../src/sync/contexts.ts';
import { SyncEngine } from '../src/sync/engine.ts';
import { diskAdapter } from './disk-adapter.ts';

// The plugin's real Obsidian file and state layer (AdapterFiles, AdapterState)
// on real disk, against the real service and local bare repos.

const PLUGIN_DIR = '.obsidian/plugins/vault-colab';
let root: string;
let db: Db;
let transport: Transport;

class DiskVault {
  readonly dir: string;
  readonly api: ApiClient;
  readonly engine: SyncEngine;
  readonly username: string;
  vaultId = 0;

  constructor(username: string, dir: string) {
    this.username = username;
    this.dir = dir;
    const adapter = diskAdapter(dir);
    this.api = new ApiClient('http://vault-colab.test', null, transport);
    this.engine = new SyncEngine(new AdapterFiles(adapter), this.api, new AdapterState(adapter, PLUGIN_DIR), parseYaml);
  }

  async put(path: string, text: string) {
    await mkdir(dirname(join(this.dir, path)), { recursive: true });
    await writeFile(join(this.dir, path), text);
  }

  async text(path: string): Promise<string | null> {
    const file = join(this.dir, path);
    return existsSync(file) ? readFile(file, 'utf8') : null;
  }

  async sync() {
    const vault = (await this.api.me()).vaults.find((v) => v.id === this.vaultId)!;
    const results = [];
    for (const ctx of mountContexts(vault, {
      configDir: '.obsidian',
      pluginDir: PLUGIN_DIR,
      username: this.username,
      renames: [],
    })) {
      const r = await this.engine.syncMount(ctx);
      if (r.gone) await this.api.deleteMount(ctx.id);
      results.push(r);
    }
    return results;
  }
}

/** What the plugin's Save does: commit every writable mount's unsaved changes. */
async function saveAll(device: { api: ApiClient; vaultId: number }): Promise<void> {
  const vault = (await device.api.me()).vaults.find((v) => v.id === device.vaultId)!;
  for (const m of vault.mounts) if (m.mode === 'rw') await device.api.save(m.id);
}

async function remoteFiles(remote: string): Promise<string[]> {
  const { stdout } = await git(['ls-tree', '-r', '--name-only', 'main'], { cwd: remote });
  return stdout.toString().trim().split('\n').sort();
}

let alice: DiskVault;
let bob: DiskVault;
const remotes: Record<string, string> = {};

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-colab-disk-'));
  const config = {
    port: 0,
    dataDir: join(root, 'service'),
    dbFile: join(root, 'db.sqlite'),
    clonesDir: join(root, 'service/clones'),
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
  };
  db = new Db(config.dbFile);
  await bootstrapAdmin(db, config);
  const { app } = createApp(db, config);
  transport = async (req) => {
    const init: RequestInit = { method: req.method, headers: req.headers };
    if (req.body !== undefined) init.body = req.body;
    const res = await app.request(req.url, init);
    return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
  };
  const admin = new ApiClient('http://vault-colab.test', null, transport);
  admin.token = (await admin.login('admin', 'admin-password-123', 'setup')).token;

  const vaults: DiskVault[] = [];
  for (const name of ['alice', 'bob']) {
    remotes[name] = join(root, `${name}.git`);
    await git(['init', '--quiet', '--bare', '--initial-branch=main', remotes[name]!]);
    const { token } = await admin.createInvite();
    const v = new DiskVault(name, join(root, 'vaults', name));
    await mkdir(v.dir, { recursive: true });
    await v.api.register({ invite: token, username: name, password: `${name}-password`, author_name: name });
    v.api.token = (await v.api.login(name, `${name}-password`, 'disk test')).token;
    const repo = await v.api.createRepo({ url: remotes[name]!, branch: 'main', auth_kind: 'none' });
    await v.api.verifyRepo(repo.id);
    v.vaultId = (await v.api.createVault(name)).id;
    await v.api.setRoot(v.vaultId, repo.id);
    vaults.push(v);
  }
  [alice, bob] = vaults as [DiskVault, DiskVault];
});

afterAll(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

describe('the plugin file layer on disk', () => {
  it('uploads every file but its own state and Finder junk', async () => {
    await alice.put('Welcome.md', 'hi\n');
    await alice.put('Projects/Trip/Packing.md', '- tent\n');
    await alice.put('Projects/Trip/Maps/route.txt', 'north\n');
    await alice.put('.obsidian/app.json', '{}\n');
    await alice.put(`${PLUGIN_DIR}/main.js`, 'code');
    await alice.put(`${PLUGIN_DIR}/data.json`, '{"token":"secret"}');
    await alice.put('.DS_Store', 'finder');
    await alice.put('Projects/.DS_Store', 'finder');
    const [r] = await alice.sync();
    expect(r!.pushed).toBe(5);
    await saveAll(alice);
    expect(await remoteFiles(remotes.alice!)).toEqual([
      '.obsidian/app.json',
      `${PLUGIN_DIR}/main.js`,
      'Projects/Trip/Maps/route.txt',
      'Projects/Trip/Packing.md',
      'Welcome.md',
    ]);
    expect(existsSync(join(alice.dir, PLUGIN_DIR, 'state'))).toBe(true);
  });

  it('writes a share mount into nested folders that do not exist yet', async () => {
    const repoId = (await alice.api.me()).repos[0]!.id;
    await alice.api.createShare(repoId, 'Projects/Trip', 'bob', 'rw');
    const offered = (await bob.api.me()).shares_offered[0]!;
    await bob.api.mountShare(offered.id, bob.vaultId, 'Trip');
    await bob.sync();
    expect(await bob.text('Trip/Maps/route.txt')).toBe('north\n');
    expect(await bob.text('Trip/Packing.md')).toBe('- tent\n');
  });

  it("round-trips an edit through the owner's repo", async () => {
    await bob.put('Trip/Packing.md', '- tent\n- stove\n');
    await bob.sync();
    await alice.sync();
    expect(await alice.text('Projects/Trip/Packing.md')).toBe('- tent\n- stove\n');
    await saveAll(bob);
    const log = (await git(['log', '-1', '--format=%an|%cn', 'main'], { cwd: remotes.alice! })).stdout
      .toString()
      .trim();
    expect(log).toBe('bob|Vault Colab');
  });

  it('sends and takes a large file in pieces, replaces it, and keeps both of two new versions', async () => {
    const laptop = new DiskVault('alice', join(root, 'vaults', 'alice-laptop'));
    await mkdir(laptop.dir, { recursive: true });
    laptop.api.token = alice.api.token;
    laptop.vaultId = alice.vaultId;
    const film = join('Films', '2026', 'talk.mp4');
    const random = () => randomBytes(9 * 1024 * 1024 + 5);
    for (const data of [random(), random()]) {
      await alice.put('Films/2026/x.md', 'x');
      await writeFile(join(alice.dir, film), data);
      await alice.sync();
      await laptop.sync();
      expect((await readFile(join(laptop.dir, film))).equals(data)).toBe(true);
    }
    const [here, there] = [random(), random()];
    await writeFile(join(alice.dir, film), here);
    await writeFile(join(laptop.dir, film), there);
    await alice.sync();
    const [r] = await laptop.sync();
    expect((await readFile(join(laptop.dir, film))).equals(here)).toBe(true);
    expect((await readFile(join(laptop.dir, r!.conflicts[0]!))).equals(there)).toBe(true);
    expect(existsSync(join(laptop.dir, PLUGIN_DIR, 'state/incoming'))).toBe(true);
    for (const id of await readdir(join(laptop.dir, PLUGIN_DIR, 'state/incoming'))) {
      expect(await readdir(join(laptop.dir, PLUGIN_DIR, 'state/incoming', id))).toEqual([]);
    }
  });

  it('removes a revoked mount folder from disk', async () => {
    const share = (await alice.api.me()).shares_owned[0]!;
    await transport({
      method: 'DELETE',
      url: `http://vault-colab.test/shares/${share.id}`,
      headers: { authorization: `Bearer ${alice.api.token}` },
    });
    const [, gone] = await bob.sync();
    expect(gone!.gone).toBe(true);
    expect(existsSync(join(bob.dir, 'Trip'))).toBe(false);
  });
});
