import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { bootstrapAdmin, createApp } from '../../service/src/app.ts';
import { Db } from '../../service/src/db.ts';
import { git } from '../../service/src/git/exec.ts';
import { ApiClient, type Transport } from '../src/api.ts';
import { AdapterFiles, AdapterState } from '../src/obsidian/adapters.ts';
import { type ContextOptions, mountContexts } from '../src/sync/contexts.ts';
import { SyncEngine } from '../src/sync/engine.ts';
import { ignoreMatcher } from '../src/sync/ignore.ts';
import { diskAdapter } from './disk-adapter.ts';

// The file layer and the state layer of the plugin on the real disk, against the
// real service.

const PLUGIN_DIR = '.obsidian/plugins/vault-collab';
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
    this.api = new ApiClient('http://vault-collab.test', null, transport);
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

  async sync(options: Partial<ContextOptions> = {}) {
    const vault = (await this.api.me()).vaults.find((v) => v.id === this.vaultId)!;
    const results = [];
    for (const ctx of mountContexts(vault, {
      configDir: '.obsidian',
      pluginDir: PLUGIN_DIR,
      username: this.username,
      renames: [],
      ...options,
    })) {
      const r = await this.engine.syncMount(ctx);
      if (r.gone) await this.api.deleteMount(ctx.id);
      results.push(r);
    }
    return results;
  }
}

/** The same as Save in the plugin: commit the unsaved changes of all the mounts with write access. */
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
  root = await mkdtemp(join(tmpdir(), 'vault-collab-disk-'));
  const config = {
    port: 0,
    dataDir: join(root, 'service'),
    dbFile: join(root, 'db.sqlite'),
    clonesDir: join(root, 'service/clones'),
    masterKey: Buffer.alloc(32, 3),
    publicHost: 'collab.example',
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
  const admin = new ApiClient('http://vault-collab.test', null, transport);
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
  it('uploads all the files, without its own state, the trash of Obsidian and the metadata files of Finder', async () => {
    await alice.put('Welcome.md', 'hi\n');
    await alice.put('Projects/Trip/Packing.md', '- tent\n');
    await alice.put('Projects/Trip/Maps/route.txt', 'north\n');
    await alice.put('.obsidian/app.json', '{}\n');
    await alice.put(`${PLUGIN_DIR}/main.js`, 'code');
    await alice.put(`${PLUGIN_DIR}/data.json`, '{"token":"secret"}');
    await alice.put('.DS_Store', 'finder');
    await alice.put('Projects/.DS_Store', 'finder');
    await alice.put('.trash/Old.md', 'deleted\n');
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

  it('writes a share mount into nested folders that do not exist', async () => {
    const repoId = (await alice.api.me()).repos[0]!.id;
    await alice.api.createShare(repoId, 'Projects/Trip', 'bob', 'rw');
    const offered = (await bob.api.me()).shares_offered[0]!;
    await bob.api.mountShare(offered.id, bob.vaultId, 'Trip');
    await bob.sync();
    expect(await bob.text('Trip/Maps/route.txt')).toBe('north\n');
    expect(await bob.text('Trip/Packing.md')).toBe('- tent\n');
  });

  it("sends an edit through the owner's repo and back", async () => {
    await bob.put('Trip/Packing.md', '- tent\n- stove\n');
    await bob.sync();
    await alice.sync();
    expect(await alice.text('Projects/Trip/Packing.md')).toBe('- tent\n- stove\n');
    await saveAll(bob);
    const log = (await git(['log', '-1', '--format=%an|%cn', 'main'], { cwd: remotes.alice! })).stdout
      .toString()
      .trim();
    expect(log).toBe('bob|Vault Collab');
  });

  it('moves a file that a different user deleted into the trash, which does not sync', async () => {
    await bob.put('Trip/Stove.md', 'gas\n');
    await bob.sync();
    await alice.sync();
    await rm(join(bob.dir, 'Trip/Stove.md'));
    await bob.sync();
    await alice.sync();
    expect(await alice.text('Projects/Trip/Stove.md')).toBeNull();
    expect(await alice.text('.trash/Stove.md')).toBe('gas\n');
    await alice.sync();
    await saveAll(alice);
    expect(await remoteFiles(remotes.alice!)).not.toContain('.trash/Stove.md');
  });

  it('sends and receives a large file in pieces, replaces it, and keeps two new versions', async () => {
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

  it('gives a pulled file the time of its last change, but not in the config folder', async () => {
    const laptop = new DiskVault('alice', join(root, 'vaults', 'alice-dates'));
    await mkdir(laptop.dir, { recursive: true });
    laptop.api.token = alice.api.token;
    laptop.vaultId = alice.vaultId;
    await laptop.sync();
    const time = async (v: DiskVault, path: string) => Math.floor((await stat(join(v.dir, path))).mtimeMs);
    const old = new Date('2020-01-02T03:04:05.678Z');
    const [note, film, config] = ['Dates/note.md', 'Dates/film.mp4', '.obsidian/hotkeys.json'] as const;
    await alice.put(note, 'one\n');
    await writeFile(join(alice.dir, film), randomBytes(5 * 1024 * 1024));
    await alice.put(config, '{}');
    for (const path of [note, film, config]) await utimes(join(alice.dir, path), old, old);
    const start = Date.now() - 1000;
    await alice.sync();
    await laptop.sync();
    expect(await time(laptop, note)).toBe(old.getTime());
    expect(await time(laptop, film)).toBe(old.getTime());
    // Obsidian finds a changed settings file by its time.
    expect(await time(laptop, config)).toBeGreaterThan(start);
    expect((await laptop.sync())[0]).toMatchObject({ pushed: 0, pulled: 0 });

    // An edit of the same size on the pulled file goes back.
    await laptop.put(note, 'two\n');
    expect((await laptop.sync())[0]).toMatchObject({ pushed: 1 });
    await alice.sync();
    expect(await alice.text(note)).toBe('two\n');
    expect(await time(alice, note)).toBe(await time(laptop, note));
  });

  describe('folders that a sync made empty', () => {
    let laptop: DiskVault;
    const at = (v: DiskVault, path: string) => join(v.dir, path);
    const folders = async (v: DiskVault, path = '') =>
      (await readdir(at(v, path), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);

    beforeAll(async () => {
      laptop = new DiskVault('alice', join(root, 'vaults', 'alice-folders'));
      await mkdir(laptop.dir, { recursive: true });
      laptop.api.token = alice.api.token;
      laptop.vaultId = alice.vaultId;
    });

    async function both(...paths: string[]) {
      for (const p of paths) await alice.put(p, `${p}\n`);
      await alice.sync();
      await laptop.sync();
    }

    it('go away with their subfolders after a rename of the folder, and are in the list of changes of the sync', async () => {
      await both('Old/a.md', 'Old/Sub/Deep/b.md');
      // Finder writes these files into each folder that it shows.
      await laptop.put('Old/.DS_Store', 'finder');
      await rename(at(alice, 'Old'), at(alice, 'New'));
      await alice.sync();
      const [r] = await laptop.sync();
      expect(existsSync(at(laptop, 'Old'))).toBe(false);
      expect(await laptop.text('New/Sub/Deep/b.md')).toBe('Old/Sub/Deep/b.md\n');
      // If not, automatic sync uses their deletion as a change by the user, and syncs again.
      expect(r!.changedLocally).toEqual(expect.arrayContaining(['Old', 'Old/Sub', 'Old/Sub/Deep']));
    });

    /** Alice deletes the folder. The laptop syncs. */
    async function deleted(folder: string, sync = () => laptop.sync()) {
      await rm(at(alice, folder), { recursive: true });
      await alice.sync();
      return (await sync())[0]!;
    }

    it('go away together with subfolders that were empty before', async () => {
      await both('Left/Full/a.md');
      await mkdir(at(laptop, 'Left/Empty/Deep'), { recursive: true });
      await laptop.put('Left/Empty/.DS_Store', 'finder');
      const r = await deleted('Left');
      expect(existsSync(at(laptop, 'Left'))).toBe(false);
      expect(r.changedLocally).toEqual(expect.arrayContaining(['Left', 'Left/Full', 'Left/Empty', 'Left/Empty/Deep']));
    });

    it('stay if the deletion was in a different folder', async () => {
      await both('Other/a.md');
      await mkdir(at(laptop, 'Alone/Empty'), { recursive: true });
      await deleted('Other');
      expect(await folders(laptop, 'Alone')).toEqual(['Empty']);
    });

    it('go away if the two devices deleted the last file', async () => {
      await both('Twice/Sub/a.md', 'Missing/Sub/a.md');
      await mkdir(at(laptop, 'Missing/Empty'));
      await rm(at(laptop, 'Twice/Sub/a.md'));
      // The folder of the file is missing here. The sync also examines its parent folder.
      await rm(at(laptop, 'Missing/Sub'), { recursive: true });
      await rm(at(alice, 'Missing'), { recursive: true });
      const r = await deleted('Twice');
      expect(r).toMatchObject({ pushed: 0, deletedLocally: 0 });
      expect(existsSync(at(laptop, 'Twice'))).toBe(false);
      expect(existsSync(at(laptop, 'Missing'))).toBe(false);
    });

    it('stay if a subfolder contains a file that does not sync', async () => {
      await both('Kept/a.md', 'Big/a.md');
      await mkdir(at(laptop, 'Kept/Empty'));
      await laptop.put('Kept/.git/config', 'a repo of its own');
      await laptop.put('Big/Sub/film.mp4', 'x'.repeat(200));
      const small = () => laptop.sync({ deviceMaxFileBytes: 100 });
      await rm(at(alice, 'Big'), { recursive: true });
      await deleted('Kept', small);
      expect(await laptop.text('Kept/.git/config')).toBe('a repo of its own');
      expect(await folders(laptop, 'Kept')).toEqual(expect.arrayContaining(['Empty', '.git']));
      expect(await laptop.text('Big/Sub/film.mp4')).toHaveLength(200);
      expect(existsSync(at(laptop, 'Kept/a.md'))).toBe(false);
      expect(existsSync(at(laptop, 'Big/a.md'))).toBe(false);
      await rm(at(laptop, 'Big'), { recursive: true });
    });

    it('stay if a subfolder is excluded, or if the device cannot list it', async () => {
      await both('Private/a.md', 'Locked/a.md');
      await mkdir(at(laptop, 'Private/Drafts'));
      await mkdir(at(laptop, 'Locked/Deep/Closed'), { recursive: true });
      await chmod(at(laptop, 'Locked/Deep/Closed'), 0);
      try {
        await rm(at(alice, 'Locked'), { recursive: true });
        await deleted('Private', () => laptop.sync({ ignored: ignoreMatcher('Private/Drafts/') }));
        expect(await folders(laptop, 'Private')).toEqual(['Drafts']);
        expect(await folders(laptop, 'Locked/Deep')).toEqual(['Closed']);
      } finally {
        await chmod(at(laptop, 'Locked/Deep/Closed'), 0o755);
      }
    });

    it('stay if the service has files in the folder', async () => {
      await both('Served/a.md', 'Served/Sub/film.mp4');
      await rm(at(laptop, 'Served/Sub/film.mp4'));
      await alice.put('Served/Sub/film.mp4', 'x'.repeat(200));
      await rm(at(alice, 'Served/a.md'));
      await alice.sync();
      // The file is above the limit of this device. Thus only the service has it.
      const [r] = await laptop.sync({ deviceMaxFileBytes: 100 });
      expect(r!.skipped).toContain('Served/Sub/film.mp4');
      expect(existsSync(at(laptop, 'Served/a.md'))).toBe(false);
      expect(await folders(laptop, 'Served')).toEqual(['Sub']);
      await laptop.sync();
    });

    it('stay if a file comes after the examination of the subfolders', async () => {
      await laptop.put('Race/a.md', 'a\n');
      await mkdir(at(laptop, 'Race/Late'));
      await mkdir(at(laptop, 'Race/Empty'));
      await rm(at(laptop, 'Race/a.md'));
      const adapter = diskAdapter(laptop.dir);
      const rmdir = adapter.rmdir.bind(adapter);
      let first = true;
      adapter.rmdir = async (path, recursive) => {
        await rmdir(path, recursive);
        if (first) await laptop.put(path === 'Race/Late' ? 'Race/Empty/new.md' : 'Race/Late/new.md', 'new\n');
        first = false;
      };
      const { removed, gone } = await new AdapterFiles(adapter).removeEmptyFolder('Race', () => false);
      expect(gone).toBe(false);
      expect(removed).toHaveLength(1);
      const [kept] = await folders(laptop, 'Race');
      expect(await laptop.text(`Race/${kept}/new.md`)).toBe('new\n');
      await rm(at(laptop, 'Race'), { recursive: true });
    });

    it('stay if a different file replaces the last one', async () => {
      await both('Swap/a.md');
      await rm(at(alice, 'Swap/a.md'));
      await alice.put('Swap/b.md', 'b\n');
      await alice.sync();
      const before = (await stat(at(laptop, 'Swap'))).ino;
      const [r] = await laptop.sync();
      expect((await stat(at(laptop, 'Swap'))).ino).toBe(before);
      expect(r!.changedLocally).not.toContain('Swap');
    });

    it('get a new name when only the letter case is different, also with an empty subfolder', async () => {
      await both('case/a.md', 'case/b.md');
      await mkdir(at(laptop, 'case/Empty'));
      await rename(at(alice, 'case'), at(alice, 'Case'));
      await alice.sync();
      await laptop.sync();
      expect((await folders(laptop)).filter((f) => f.toLowerCase() === 'case')).toEqual(['Case']);
      // There is nothing to send back. A change here undoes the rename on all the devices.
      const [r] = await laptop.sync();
      expect(r).toMatchObject({ pushed: 0, pulled: 0, deletedLocally: 0 });
      expect((await alice.sync())[0]).toMatchObject({ pushed: 0, pulled: 0, deletedLocally: 0 });
    });
  });

  it('syncs the other files when it cannot read a file or list a folder, and deletes nothing', async () => {
    for (const path of ['Locked/file.md', 'Locked/deep/in folder.md', 'Locked/open.md']) await alice.put(path, 'one\n');
    await alice.sync();
    await alice.put('Locked/file.md', 'two, longer\n');
    await alice.put('Locked/open.md', 'two, longer\n');
    const locked = [join(alice.dir, 'Locked/file.md'), join(alice.dir, 'Locked/deep')] as const;
    for (const path of locked) await chmod(path, 0);
    try {
      const [r] = await alice.sync();
      expect(r!.failed.sort()).toEqual(['Locked/deep', 'Locked/file.md']);
      expect(r!.pushed).toBe(1);
      const tree = (await alice.api.tree((await alice.api.me()).vaults[0]!.mounts[0]!.id)).files.map((f) => f.path);
      expect(tree).toEqual(expect.arrayContaining(['Locked/file.md', 'Locked/deep/in folder.md', 'Locked/open.md']));
    } finally {
      await chmod(locked[0], 0o644);
      await chmod(locked[1], 0o755);
    }
    expect((await alice.sync())[0]).toMatchObject({ failed: [], pushed: 1, deletedLocally: 0 });
  });

  it('writes a conflict copy of a file with the longest possible name', async () => {
    const name = `${'n'.repeat(252)}.md`;
    await alice.put(name, 'start\n');
    await alice.sync();
    const id = (await alice.api.me()).vaults[0]!.mounts[0]!.id;
    const { sha } = (await alice.api.tree(id)).files.find((f) => f.path === name)!;
    await alice.api.changes(id, { changes: [{ op: 'update', path: name, sha, content: btoa('service\n') }] });
    await alice.put(name, 'device\n');
    const [r] = await alice.sync();
    expect(r!.conflicts).toHaveLength(1);
    expect(await alice.text(name)).toBe('service\n');
    expect(await alice.text(r!.conflicts[0]!)).toBe('device\n');
  });

  it('removes the folder of a revoked mount from the disk', async () => {
    const share = (await alice.api.me()).shares_owned[0]!;
    await transport({
      method: 'DELETE',
      url: `http://vault-collab.test/shares/${share.id}`,
      headers: { authorization: `Bearer ${alice.api.token}` },
    });
    const [, gone] = await bob.sync();
    expect(gone!.gone).toBe(true);
    expect(existsSync(join(bob.dir, 'Trip'))).toBe(false);
  });
});

describe('a damaged state file', () => {
  const [one, two] = ['a', 'b'].map((c) => ({ head: c, files: { 'x.md': { sha: c, size: 1, mtime: 1 } } }));
  const file = (dir: string, name: string) => join(dir, PLUGIN_DIR, 'state', name);

  async function store() {
    const dir = await mkdtemp(join(root, 'state-'));
    let lost = 0;
    const state = new AdapterState(diskAdapter(dir), PLUGIN_DIR, () => void lost++);
    // Obsidian makes this folder.
    await mkdir(join(dir, PLUGIN_DIR), { recursive: true });
    await state.save(7, one!);
    await state.save(7, two!);
    return { dir, state, lost: () => lost };
  }

  it('is replaced by the state before it', async () => {
    const { dir, state, lost } = await store();
    expect(await state.load(7)).toEqual(two);
    await writeFile(file(dir, 'mount-7.json'), '{"head":"b","files":{"x.m');
    expect(await state.load(7)).toEqual(one);
    // The damaged file does not replace the good one at the next write.
    await state.save(7, two!);
    await writeFile(file(dir, 'mount-7.json'), '');
    expect(await state.load(7)).not.toBeNull();
    expect(lost()).toBe(0);
  });

  it('is replaced when Obsidian stopped before the new file', async () => {
    const { dir, state, lost } = await store();
    await rm(file(dir, 'mount-7.json'));
    expect(await state.load(7)).toEqual(one);
    expect(lost()).toBe(0);
  });

  it('gives no state and one message when the two files are damaged', async () => {
    const { dir, state, lost } = await store();
    for (const name of ['mount-7.json', 'mount-7.previous.json']) await writeFile(file(dir, name), 'null');
    expect(await state.load(7)).toBeNull();
    expect(await state.load(7)).toBeNull();
    expect(lost()).toBe(1);
  });

  it('never reads a file that a save writes at the same time', async () => {
    const { state, lost } = await store();
    const big = {
      head: 'c',
      files: Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`${i}.md`, one!.files['x.md']!])),
    };
    const reads = Array.from({ length: 10 }, () => [state.save(7, big), state.load(7)]).flat();
    expect((await Promise.all(reads)).filter((r) => r === null)).toEqual([]);
    expect(lost()).toBe(0);
  });

  it('is deleted together with the state before it', async () => {
    const { dir, state } = await store();
    await state.clear(7);
    for (const name of ['mount-7.json', 'mount-7.previous.json']) expect(existsSync(file(dir, name)), name).toBe(false);
  });
});
