import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { conflictPath, gitBlobSha, syncLimits, type VaultInfo } from '@vault-colab/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { bootstrapAdmin, createApp } from '../../service/src/app.ts';
import type { Config } from '../../service/src/config.ts';
import { Db } from '../../service/src/db.ts';
import { git } from '../../service/src/git/exec.ts';
import { ApiClient, ApiError, type Transport } from '../src/api.ts';
import { mountContexts, recordRename, renamesToKeep } from '../src/sync/contexts.ts';
import { SyncEngine } from '../src/sync/engine.ts';
import { ignoreMatcher } from '../src/sync/ignore.ts';
import { mergeText } from '../src/sync/merge.ts';
import type { MountResult, SyncApi, Transfer } from '../src/sync/types.ts';
import { MemoryFiles, MemoryState } from './memory.ts';

let root: string;
let db: Db;
let transport: Transport;
let service: ReturnType<typeof createApp>;
const remotes: Record<string, string> = {};
/** Repo ids on the service, by the name of their remote. */
const repoIds: Record<string, number> = {};

class Device {
  readonly files = new MemoryFiles();
  readonly state = new MemoryState();
  readonly api: ApiClient;
  readonly engine: SyncEngine;
  readonly username: string;
  vaultId = 0;
  renames: [string, string][] = [];
  /** Makes every request with changes fail, as if the device went offline mid-sync. */
  offlineForCommits = false;
  /** Requests with changes this device sent. */
  changeRequests = 0;
  /** Files this device uploaded raw, before the changes that name them. */
  uploads = 0;
  /** Bytes of each piece this device sent of them. */
  pieces: number[] = [];
  /** Fails every piece after this many in all, as if the device went offline. */
  offlineAfterPieces: number | null = null;
  /** Bytes of each piece this device asked for, of files it downloads. */
  parts: number[] = [];
  /** Fails every further piece after this many, as if the device went offline. */
  offlineAfterParts: number | null = null;
  /** The size of a piece, in place of the service's 4 MiB. */
  pieceBytes: number | null = null;
  /** Runs once before this device's next upload. */
  beforeUpload: (() => void) | null = null;
  /** The largest file sent inline, in place of the service's 1 MiB, so small files test uploads. */
  maxInlineBytes: number | null = null;
  /** Runs once before this device's next blob read: another device's change landing in between. */
  beforeBlob: (() => Promise<void>) | null = null;
  /** Vault paths of notes live on this device right now. */
  readonly live = new Set<string>();
  /** This device's own limit, below the service's (the setting "Largest file this device syncs"). */
  maxFileBytes: number | null = null;
  /** Told how far a large file is. */
  progress: ((t: Transfer) => void) | null = null;
  /** The ignore list in the settings. */
  ignore = '';
  /** Per vault path, the blob a note last had in common with its live document (the plugin's liveBases). */
  readonly liveBases = new Map<string, string>();

  constructor(username: string) {
    this.username = username;
    this.api = new ApiClient(
      'http://vault-colab.test',
      null,
      async (req) => {
        const part = /[?&]length=(\d+)/.exec(req.url);
        if (part) {
          if (this.offlineAfterParts !== null && this.parts.length >= this.offlineAfterParts)
            return Promise.reject(new Error('offline'));
          this.parts.push(Number(part[1]));
        }
        if (req.url.includes('/blob/') && this.beforeBlob) {
          const hook = this.beforeBlob;
          this.beforeBlob = null;
          await hook();
        }
        if (req.url.includes('/blobs/')) {
          this.pieces.push(req.body!.length);
          if (this.offlineAfterPieces !== null && this.pieces.length > this.offlineAfterPieces)
            return Promise.reject(new Error('offline'));
          if (/offset=0$/.test(req.url)) this.uploads++;
          const hook = this.beforeUpload;
          this.beforeUpload = null;
          hook?.();
        }
        if (!req.url.endsWith('/changes')) return transport(req);
        if (this.offlineForCommits) return Promise.reject(new Error('offline'));
        this.changeRequests++;
        return transport(req);
      },
      async () => {},
    );
    this.engine = new SyncEngine(this.files, this.api, this.state, parseYaml, () => new Date('2026-11-21T12:00:00Z'));
  }

  async login(password: string) {
    this.api.token = (await this.api.login(this.username, password, 'test device')).token;
  }

  /** A rename as Obsidian's vault reports it. */
  async rename(from: string, to: string) {
    await this.files.rename(from, to);
    this.renames.push([from, to]);
  }

  /** What the plugin's Save does after its sync: commit every writable mount's unsaved changes. */
  async save(): Promise<number> {
    const me = await this.api.me();
    const vault = me.vaults.find((v) => v.id === this.vaultId)!;
    let saved = 0;
    for (const m of vault.mounts) if (m.mode === 'rw') saved += (await this.api.save(m.id)).saved;
    return saved;
  }

  /** What the plugin's Sync now does for the current vault; throws the first mount's error at the end. */
  async sync(): Promise<MountResult[]> {
    const me = await this.api.me();
    const vault = me.vaults.find((v) => v.id === this.vaultId)!;
    const synced = this.renames.length;
    const limits = syncLimits(me.limits);
    if (this.maxInlineBytes !== null) limits.maxInlineBytes = this.maxInlineBytes;
    if (this.pieceBytes !== null) limits.pieceBytes = this.pieceBytes;
    const contexts = mountContexts(vault, {
      limits,
      deviceMaxFileBytes: this.maxFileBytes,
      configDir: '.obsidian',
      pluginDir: '.obsidian/plugins/vault-colab',
      username: this.username,
      renames: [...this.renames],
      live: (p) => this.live.has(p),
      ignored: ignoreMatcher(this.ignore),
      liveBase: (p) => this.liveBases.get(p) ?? null,
      progress: (t) => this.progress?.(t),
    });
    const results: MountResult[] = [];
    const unfinished = new Set<number>();
    let error: unknown = null;
    for (const ctx of contexts) {
      try {
        const r = await this.engine.syncMount(ctx);
        if (r.gone) await this.api.deleteMount(ctx.id);
        if (r.paused) unfinished.add(ctx.id);
        results.push(r);
      } catch (e) {
        unfinished.add(ctx.id);
        error ??= e;
      }
    }
    this.renames = renamesToKeep(this.renames, synced, contexts, unfinished);
    if (error) throw error;
    return results;
  }
}

/** A file as the service holds it for every device: in the repo's working copy, saved or not. */
async function remoteFile(owner: string, path: string): Promise<string | null> {
  try {
    const clone = join(root, 'clones', `${repoIds[owner]}.git`);
    return (await git(['show', `refs/vault-colab/work:${path}`], { cwd: clone })).stdout.toString();
  } catch {
    return null;
  }
}

/** A file as the branch on the Git host has it: saved. */
async function savedFile(owner: string, path: string): Promise<string | null> {
  try {
    return (await git(['show', `main:${path}`], { cwd: remotes[owner]! })).stdout.toString();
  } catch {
    return null;
  }
}

async function remoteLog(owner: string, format: string, n = 1): Promise<string> {
  return (await git(['log', `-${n}`, `--format=${format}`, 'main'], { cwd: remotes[owner]! })).stdout.toString().trim();
}

let marcel: Device;
let phone: Device;
let anna: Device;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-colab-sync-'));
  const config: Config = {
    port: 0,
    dataDir: root,
    dbFile: join(root, 'db.sqlite'),
    clonesDir: join(root, 'clones'),
    masterKey: Buffer.alloc(32, 9),
    publicHost: 'colab.example',
    adminPassword: 'admin-password-123',
    allowLocalRemotes: true,
    fetchIntervalMs: 0,
    workBackupMs: 0,
    autosaveHour: null,
    backupDir: join(root, 'backup'),
    backupIntervalMs: 0,
    maxFileBytes: 1024 * 1024,
    // This file sends far more than a minute's 60 changes; a 429, sent again, would count as a request too.
    rateLimits: { commitsPerMinute: 10_000, readsPerMinute: 100_000 },
  };
  db = new Db(config.dbFile);
  await bootstrapAdmin(db, config);
  service = createApp(db, config);
  const { app } = service;
  transport = async (req) => {
    const init: RequestInit = { method: req.method, headers: req.headers };
    if (req.body !== undefined) init.body = req.body;
    const res = await app.request(req.url, init);
    return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
  };

  const admin = new ApiClient('http://vault-colab.test', null, transport);
  admin.token = (await admin.login('admin', 'admin-password-123', 'setup')).token;

  for (const name of ['marcel', 'anna']) {
    const invite = await transport({
      method: 'POST',
      url: 'http://vault-colab.test/invites',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    const token = JSON.parse(new TextDecoder().decode(invite.bytes)).token as string;
    await transport({
      method: 'POST',
      url: 'http://vault-colab.test/register',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ invite: token, username: name, password: `${name}-password`, author_name: name }),
    });
    remotes[name] = join(root, `${name}.git`);
    await git(['init', '--quiet', '--bare', '--initial-branch=main', remotes[name]!]);
  }

  marcel = new Device('marcel');
  phone = new Device('marcel');
  anna = new Device('anna');
  await marcel.login('marcel-password');
  await phone.login('marcel-password');
  await anna.login('anna-password');

  for (const [device, name] of [
    [marcel, 'marcel'],
    [anna, 'anna'],
  ] as const) {
    const repo = await transport({
      method: 'POST',
      url: 'http://vault-colab.test/repos',
      headers: { authorization: `Bearer ${device.api.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ url: remotes[name], auth_kind: 'none' }),
    });
    const repoId = JSON.parse(new TextDecoder().decode(repo.bytes)).id as number;
    repoIds[name] = repoId;
    await device.api.verifyRepo(repoId);
    const vault = await device.api.createVault(name === 'marcel' ? 'Personal' : 'Travel');
    await device.api.setRoot(vault.id, repoId);
    device.vaultId = vault.id;
  }
  phone.vaultId = marcel.vaultId;
});

afterAll(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

describe('sync engine against the service', () => {
  it('imports a vault, .obsidian included, but never its own state', async () => {
    marcel.files.set('Projects/Trip/Packing.md', '# Packing\n- tent\n- stove\n- map\n');
    marcel.files.set('Inbox.md', 'private\n');
    marcel.files.set('.obsidian/app.json', '{"a":1}\n');
    marcel.files.set('.obsidian/plugins/vault-colab/data.json', '{"token":"secret"}');
    marcel.files.set('.obsidian/plugins/vault-colab/main.js', 'plugin code');
    marcel.files.set('.obsidian/plugins/vault-colab/state/1.json', '{}');
    const [r] = await marcel.sync();
    expect(r!.pushed).toBe(4);
    expect(await remoteFile('marcel', '.obsidian/app.json')).toBe('{"a":1}\n');
    expect(await remoteFile('marcel', '.obsidian/plugins/vault-colab/main.js')).toBe('plugin code');
    expect(await remoteFile('marcel', '.obsidian/plugins/vault-colab/data.json')).toBeNull();
    // Synced, not saved; the save commits it all as the import.
    expect(await savedFile('marcel', '.obsidian/app.json')).toBeNull();
    expect(await marcel.save()).toBe(4);
    expect(await savedFile('marcel', '.obsidian/app.json')).toBe('{"a":1}\n');
    expect(await remoteLog('marcel', '%an|%cn|%s')).toBe('marcel|Vault Colab|Initial import');
  });

  it('brings a second device up without pushing anything', async () => {
    phone.files.set('Inbox.md', 'private\n');
    const [r] = await phone.sync();
    expect(r!.pushed).toBe(0);
    expect(r!.pulled).toBe(3);
    expect(phone.files.text('Projects/Trip/Packing.md')).toBe('# Packing\n- tent\n- stove\n- map\n');
  });

  it('mounts a shared folder for the recipient, outside her own repo', async () => {
    const me = await marcel.api.me();
    await marcel.api.createShare(me.repos[0]!.id, 'Projects/Trip', 'anna', 'rw');
    anna.files.set('Ideas.md', 'ideas\n');
    const offered = (await anna.api.me()).shares_offered[0]!;
    await anna.api.mountShare(offered.id, anna.vaultId, 'Trip');

    await anna.sync();
    expect(anna.files.text('Trip/Packing.md')).toBe('# Packing\n- tent\n- stove\n- map\n');
    expect(await remoteFile('anna', 'Ideas.md')).toBe('ideas\n');
    expect(await remoteFile('anna', 'Trip/Packing.md')).toBeNull();
  });

  it("commits the recipient's edit to the owner's repo under her name", async () => {
    anna.files.set('Trip/Route.md', 'north\n');
    await anna.sync();
    expect(await remoteFile('marcel', 'Projects/Trip/Route.md')).toBe('north\n');
    expect(await anna.save()).toBeGreaterThan(0);
    expect(await remoteLog('marcel', '%an|%cn')).toBe('anna|Vault Colab');

    await marcel.sync();
    expect(marcel.files.text('Projects/Trip/Route.md')).toBe('north\n');
  });

  it('merges edits to different lines of the same note', async () => {
    marcel.files.set('Projects/Trip/Packing.md', '# Packing list\n- tent\n- stove\n- map\n');
    anna.files.set('Trip/Packing.md', '# Packing\n- tent\n- stove\n- map\n- compass\n');
    await marcel.sync();
    const [, share] = await anna.sync();
    expect(share!.merged).toBe(1);
    const merged = '# Packing list\n- tent\n- stove\n- map\n- compass\n';
    expect(anna.files.text('Trip/Packing.md')).toBe(merged);
    expect(await remoteFile('marcel', 'Projects/Trip/Packing.md')).toBe(merged);
  });

  it('keeps both versions when edits overlap', async () => {
    await marcel.sync();
    marcel.files.set('Projects/Trip/Packing.md', '# Packing list\n- big tent\n- stove\n- map\n- compass\n');
    anna.files.set('Trip/Packing.md', '# Packing list\n- small tent\n- stove\n- map\n- compass\n');
    await marcel.sync();
    const [, share] = await anna.sync();
    const copy = `Trip/${conflictPath('Packing.md', 'anna', new Date('2026-11-21T12:00:00Z'))}`;
    expect(share!.conflicts).toEqual([copy]);
    expect(anna.files.text('Trip/Packing.md')).toContain('big tent');
    expect(anna.files.text(copy)).toContain('small tent');
    expect(await remoteFile('marcel', 'Projects/Trip/Packing (conflict 2026-11-21 anna).md')).toContain('small tent');
  });

  it('lets an edit win over a delete', async () => {
    await marcel.sync();
    await anna.sync();
    await marcel.files.remove('Projects/Trip/Route.md');
    anna.files.set('Trip/Route.md', 'north, then east\n');
    await marcel.sync();
    await anna.sync();
    expect(await remoteFile('marcel', 'Projects/Trip/Route.md')).toBe('north, then east\n');
    await marcel.sync();
    expect(marcel.files.text('Projects/Trip/Route.md')).toBe('north, then east\n');
  });

  it('sends a clean rename as a rename', async () => {
    await marcel.rename('Inbox.md', 'Archive/Inbox.md');
    const [r] = await marcel.sync();
    expect(r!.pushed).toBe(1);
    expect(await remoteFile('marcel', 'Archive/Inbox.md')).toBe('private\n');
    expect(await remoteFile('marcel', 'Inbox.md')).toBeNull();
    await marcel.save();
    const status = (
      await git(['show', '--name-status', '--format=', '-M', 'main'], { cwd: remotes.marcel! })
    ).stdout.toString();
    expect(status).toMatch(/^R100\tInbox\.md\tArchive\/Inbox\.md/m);
  });

  it('keeps a rename for the next run when the sync fails', async () => {
    await marcel.rename('Archive/Inbox.md', 'Archive/2026/Inbox.md');
    marcel.offlineForCommits = true;
    await expect(marcel.sync()).rejects.toThrow('offline');
    expect(marcel.renames).toEqual([['Archive/Inbox.md', 'Archive/2026/Inbox.md']]);

    marcel.offlineForCommits = false;
    const [r] = await marcel.sync();
    expect(marcel.renames).toEqual([]);
    // One rename op; a lost rename would go out as a delete plus a create.
    expect(r!.pushed).toBe(1);
    expect(await remoteFile('marcel', 'Archive/2026/Inbox.md')).toBe('private\n');
  });

  it('keeps each device its own workspace layout', async () => {
    await phone.sync();
    marcel.files.set('.obsidian/workspace.json', '{"laptop":true}');
    await marcel.sync();
    phone.files.set('.obsidian/workspace.json', '{"phone":true}');
    const [r] = await phone.sync();
    expect(r!.conflicts).toEqual([]);
    expect(phone.files.text('.obsidian/workspace.json')).toBe('{"phone":true}');
    expect(await remoteFile('marcel', '.obsidian/workspace.json')).toBe('{"phone":true}');
  });

  it('leaves files on the ignore list alone in both directions', async () => {
    phone.files.set('Notes.tmp', 'from the phone\n');
    await phone.sync();
    marcel.ignore = '# scratch files\n*.tmp\nScratch/\n';
    marcel.files.set('Notes.tmp', 'from the laptop\n');
    marcel.files.set('Scratch/Draft.md', 'draft\n');
    const [first] = await marcel.sync();
    expect(first!.changedLocally).toEqual([]);
    expect(first!.conflicts).toEqual([]);
    expect(marcel.files.text('Notes.tmp')).toBe('from the laptop\n');
    expect(await remoteFile('marcel', 'Notes.tmp')).toBe('from the phone\n');
    expect(await remoteFile('marcel', 'Scratch/Draft.md')).toBeNull();

    // Deleted on the laptop, still ignored: the repo keeps it.
    await marcel.files.remove('Notes.tmp');
    await marcel.sync();
    expect(await remoteFile('marcel', 'Notes.tmp')).toBe('from the phone\n');

    // Off the list again: the laptop catches up like any device.
    marcel.ignore = '';
    await marcel.sync();
    expect(marcel.files.text('Notes.tmp')).toBe('from the phone\n');
    expect(await remoteFile('marcel', 'Scratch/Draft.md')).toBe('draft\n');
    marcel.files.set('Scratch/Draft.md', '');
    await marcel.files.remove('Scratch/Draft.md');
    await marcel.files.remove('Notes.tmp');
    await marcel.sync();
    await phone.sync();
  });

  it("leaves out what the repo's ignore list names, on every device, and sends nothing of it", async () => {
    await marcel.api.updateRepo(repoIds.marcel!, { ignore: '*.cache\n' });
    marcel.files.set('Index.cache', 'built on the laptop\n');
    const sent: string[] = [];
    const changes = marcel.api.changes.bind(marcel.api);
    marcel.api.changes = async (id, request) => {
      sent.push(...request.changes.map((c) => c.path));
      return changes(id, request);
    };
    try {
      await marcel.sync();
    } finally {
      marcel.api.changes = changes;
    }
    expect(sent).not.toContain('Index.cache');
    expect(await remoteFile('marcel', 'Index.cache')).toBeNull();
    expect(marcel.files.text('Index.cache')).toBe('built on the laptop\n');
    await phone.sync();
    expect(phone.files.text('Index.cache')).toBeUndefined();

    await marcel.api.updateRepo(repoIds.marcel!, { ignore: '' });
    await marcel.files.remove('Index.cache');
    await marcel.sync();
  });

  it('skips files above its own limit both ways, and leaves them to the other devices', async () => {
    const big = 'x'.repeat(4000);
    marcel.files.set('Video.bin', big);
    await marcel.sync();
    phone.maxFileBytes = 1000;
    try {
      const [first] = await phone.sync();
      expect(first!.skipped).toEqual(['Video.bin']);
      expect(phone.files.text('Video.bin')).toBeUndefined();
      // One of its own: kept here, never sent.
      phone.files.set('Clip.bin', big);
      const [second] = await phone.sync();
      expect(second!.skipped.sort()).toEqual(['Clip.bin', 'Video.bin']);
      expect(await remoteFile('marcel', 'Clip.bin')).toBeNull();
      // A plugin larger than the limit still arrives: the config folder is spared.
      marcel.files.set('.obsidian/plugins/big-plugin/main.js', big);
      await marcel.sync();
      await phone.sync();
      expect(phone.files.text('.obsidian/plugins/big-plugin/main.js')).toBe(big);
      // The laptop's edit of the big file does not reach the phone, nor does the phone delete it.
      marcel.files.set('Video.bin', `${big}y`);
      await marcel.sync();
      await phone.sync();
      expect(await remoteFile('marcel', 'Video.bin')).toBe(`${big}y`);
    } finally {
      phone.maxFileBytes = null;
    }
    await phone.files.remove('Clip.bin');
    await marcel.files.remove('Video.bin');
    await marcel.files.remove('.obsidian/plugins/big-plugin/main.js');
    await marcel.sync();
    await phone.sync();
    expect(phone.files.text('Video.bin')).toBeUndefined();
  });

  it("pauses a share whose folder is gone from the owner's repo, leaving the copy alone", async () => {
    await marcel.sync();
    await anna.sync();
    const tripPaths = marcel.files.paths().filter((p) => p.startsWith('Projects/Trip/'));
    const saved = new Map(tripPaths.map((p) => [p, marcel.files.text(p)!]));
    const annaBefore = anna.files.paths().filter((p) => p.startsWith('Trip/'));
    expect(annaBefore.length).toBeGreaterThan(0);

    // The owner deletes the shared folder, e.g. outside Obsidian.
    for (const p of tripPaths) await marcel.files.remove(p);
    await marcel.sync();
    const [, share] = await anna.sync();
    expect(share!.paused).toBe('share_broken');
    expect(anna.files.paths().filter((p) => p.startsWith('Trip/'))).toEqual(annaBefore);

    // Restoring it resumes the share with nothing lost.
    for (const [p, text] of saved) marcel.files.set(p, text);
    await marcel.sync();
    const [, resumed] = await anna.sync();
    expect(resumed!.paused).toBeNull();
    expect(anna.files.paths().filter((p) => p.startsWith('Trip/'))).toEqual(annaBefore);
  });

  it('cleans up a revoked share, keeping unsynced local edits', async () => {
    await anna.sync();
    anna.files.set('Trip/Notes.md', 'not yet synced\n');
    const share = (await marcel.api.me()).shares_owned[0]!;
    await transport({
      method: 'DELETE',
      url: `http://vault-colab.test/shares/${share.id}`,
      headers: { authorization: `Bearer ${marcel.api.token}` },
    });
    const [, gone] = await anna.sync();
    expect(gone!.gone).toBe(true);
    expect(anna.files.paths().some((p) => p.startsWith('Trip/'))).toBe(false);
    expect(anna.files.text('Trip (unshared)/Notes.md')).toBe('not yet synced\n');
    const vault = (await anna.api.me()).vaults[0]!;
    expect(vault.mounts.map((m) => m.kind)).toEqual(['root']);
  });
});

describe('mergeText', () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  it('merges a canvas by card, where both added one at the end', () => {
    const line = (id: string) => `\t\t{"id":"${id}","type":"text","text":"${id}","x":0,"y":0,"width":250,"height":60}`;
    const canvas = (...ids: string[]) => `{\n\t"nodes":[\n${ids.map(line).join(',\n')}\n\t],\n\t"edges":[]\n}`;
    const merged = mergeText(
      'Board.canvas',
      enc(canvas('a')),
      enc(canvas('a', 'mine')),
      enc(canvas('a', 'theirs')),
      parseYaml,
    );
    expect(new TextDecoder().decode(merged!)).toBe(canvas('a', 'theirs', 'mine'));
  });

  it('refuses a merge that breaks JSON', () => {
    const base = enc('{\n"a": 1\n}\n');
    const local = enc('{\n"a": 1,\n"b": 2\n}\n');
    const remote = enc('{\n"a": 1,\n"c": 3\n}\n');
    expect(mergeText('x.json', base, local, remote, parseYaml)).toBeNull();
  });

  const base = enc('views:\n  - type: table\n    name: All\n    limit: 10\n  - type: cards\n    name: Board\n');

  it('merges edits to separate lines of a base, which is YAML', () => {
    const local = enc(
      'views:\n  - type: table\n    name: Everything\n    limit: 10\n  - type: cards\n    name: Board\n',
    );
    const remote = enc('views:\n  - type: table\n    name: All\n    limit: 10\n  - type: cards\n    name: Wall\n');
    const merged = mergeText('Tasks.base', base, local, remote, parseYaml);
    expect(new TextDecoder().decode(merged!)).toBe(
      'views:\n  - type: table\n    name: Everything\n    limit: 10\n  - type: cards\n    name: Wall\n',
    );
  });

  it('refuses a merge that breaks a base', () => {
    // Both sides give the first view an order, on lines apart: a duplicate key.
    const local = enc(
      'views:\n  - type: table\n    order: [file.name]\n    limit: 10\n  - type: cards\n    name: Board\n',
    );
    const remote = enc(
      'views:\n  - type: table\n    name: All\n    limit: 10\n    order: [file.mtime]\n  - type: cards\n    name: Board\n',
    );
    expect(mergeText('Tasks.base', base, local, remote, parseYaml)).toBeNull();
  });
});

describe('renamesToKeep', () => {
  const vault = {
    id: 1,
    name: 'V',
    mounts: [
      {
        id: 1,
        kind: 'root' as const,
        name: null,
        mode: 'rw' as const,
        shared_by: null,
        repo_id: 1,
        state: 'ok' as const,
      },
      {
        id: 2,
        kind: 'share' as const,
        name: 'Trip',
        mode: 'rw' as const,
        shared_by: 'x',
        repo_id: null,
        state: 'active' as const,
      },
    ],
  };
  const pending: [string, string][] = [
    ['a.md', 'b.md'],
    ['Trip/a.md', 'Trip/b.md'],
    ['c.md', 'Trip/c.md'],
  ];
  const contexts = mountContexts(vault, { configDir: '.obsidian', pluginDir: 'p', username: 'u', renames: pending });

  it("keeps a failed mount's renames and drops the rest", () => {
    expect(renamesToKeep(pending, 3, contexts, new Set([2]))).toEqual([['Trip/a.md', 'Trip/b.md']]);
    expect(renamesToKeep(pending, 3, contexts, new Set())).toEqual([]);
  });

  it('keeps renames seen while the sync ran', () => {
    expect(renamesToKeep([...pending, ['x.md', 'y.md']], 3, contexts, new Set())).toEqual([['x.md', 'y.md']]);
  });
});

describe('a branch deleted on the host', () => {
  it("keeps the owner's devices syncing against the working copy, and saves once it is back", async () => {
    const before = marcel.files.paths();
    expect(before.length).toBeGreaterThan(3);
    const head = (await git(['rev-parse', 'main'], { cwd: remotes.marcel! })).stdout.toString().trim();
    await git(['update-ref', '-d', 'refs/heads/main'], { cwd: remotes.marcel! });
    try {
      marcel.files.set('While gone.md', 'still syncing\n');
      const [r] = await marcel.sync();
      expect(r!.paused).toBeNull();
      expect(r!.deletedLocally).toBe(0);
      expect(marcel.files.paths()).toEqual([...before, 'While gone.md'].sort());
      await phone.sync();
      expect(phone.files.text('While gone.md')).toBe('still syncing\n');
      await expect(marcel.save()).rejects.toThrow(/branch/);
    } finally {
      await git(['update-ref', 'refs/heads/main', head], { cwd: remotes.marcel! });
    }
    expect(await marcel.save()).toBeGreaterThan(0);
    expect(await savedFile('marcel', 'While gone.md')).toBe('still syncing\n');
  });
});

describe('a repo that lost push access', () => {
  it('keeps syncing between devices; only a save needs the host', async () => {
    await marcel.sync();
    await phone.sync();
    const repoId = (await marcel.api.me()).repos[0]!.id;
    db.run("UPDATE repos SET state = 'no_push' WHERE id = ?", repoId);
    marcel.files.set('From laptop.md', 'laptop\n');
    const [sent] = await marcel.sync();
    expect(sent!.noPush).toBe(0);
    expect(await remoteFile('marcel', 'From laptop.md')).toBe('laptop\n');
    await phone.sync();
    expect(phone.files.text('From laptop.md')).toBe('laptop\n');
    db.run("UPDATE repos SET state = 'ok' WHERE id = ?", repoId);
  });
});

describe('cases beyond the walkthrough', () => {
  const commits = async () =>
    Number((await git(['rev-list', '--count', 'main'], { cwd: remotes.marcel! })).stdout.toString().trim());

  it('sends more than 50 changes in several requests, which one save commits as one', async () => {
    await marcel.sync();
    await marcel.save();
    const before = await commits();
    const sent = marcel.changeRequests;
    for (let i = 0; i < 120; i++) marcel.files.set(`Bulk/${i}.md`, `${i}\n`);
    const [r] = await marcel.sync();
    expect(r!.pushed).toBe(120);
    expect(marcel.changeRequests - sent).toBe(3);
    expect(await remoteFile('marcel', 'Bulk/119.md')).toBe('119\n');
    expect(await commits()).toBe(before);
    expect(await marcel.save()).toBe(120);
    expect((await commits()) - before).toBe(1);
  });

  it('merges or keeps both versions when two devices of one user edit the same note', async () => {
    marcel.files.set('Shared note.md', 'one\ntwo\nthree\n');
    await marcel.sync();
    await phone.sync();

    marcel.files.set('Shared note.md', 'ONE\ntwo\nthree\n');
    phone.files.set('Shared note.md', 'one\ntwo\nTHREE\n');
    await marcel.sync();
    const [merged] = await phone.sync();
    expect(merged!.merged).toBe(1);
    expect(phone.files.text('Shared note.md')).toBe('ONE\ntwo\nTHREE\n');

    await marcel.sync();
    marcel.files.set('Shared note.md', 'ONE\nlaptop\nTHREE\n');
    phone.files.set('Shared note.md', 'ONE\nphone\nTHREE\n');
    await marcel.sync();
    const [conflicted] = await phone.sync();
    const copy = conflictPath('Shared note.md', 'marcel', new Date('2026-11-21T12:00:00Z'));
    expect(conflicted!.conflicts).toEqual([copy]);
    expect(phone.files.text('Shared note.md')).toBe('ONE\nlaptop\nTHREE\n');
    expect(phone.files.text(copy)).toBe('ONE\nphone\nTHREE\n');
    await marcel.sync();
    expect(marcel.files.text(copy)).toBe('ONE\nphone\nTHREE\n');
  });

  it('merges edits to separate lines of a base between two devices', async () => {
    marcel.files.set(
      'Tasks.base',
      'filters:\n  and:\n    - file.hasTag("task")\nviews:\n  - type: table\n    name: Table\n',
    );
    await marcel.sync();
    await phone.sync();
    marcel.files.set(
      'Tasks.base',
      'filters:\n  and:\n    - file.hasTag("todo")\nviews:\n  - type: table\n    name: Table\n',
    );
    phone.files.set(
      'Tasks.base',
      'filters:\n  and:\n    - file.hasTag("task")\nviews:\n  - type: table\n    name: Open\n',
    );
    await marcel.sync();
    const [r] = await phone.sync();
    expect(r!.merged).toBe(1);
    expect(r!.conflicts).toEqual([]);
    const merged = 'filters:\n  and:\n    - file.hasTag("todo")\nviews:\n  - type: table\n    name: Open\n';
    expect(phone.files.text('Tasks.base')).toBe(merged);
    expect(await remoteFile('marcel', 'Tasks.base')).toBe(merged);
  });

  describe('a file changed on the device while a sync runs', () => {
    /** Both devices have the note, then the laptop's version of it goes up. */
    const remoteChange = async (path: string, before: string, after: string) => {
      marcel.files.set(path, before);
      await marcel.sync();
      await phone.sync();
      marcel.files.set(path, after);
      await marcel.sync();
    };
    const typedDuringDownload = (path: string, text: string) => {
      phone.beforeBlob = async () => phone.files.set(path, text);
    };

    it('merges what was typed while a newer version downloaded', async () => {
      await remoteChange('Typed 1.md', '1\n2\n3\n', '1\n2\n3\nlaptop\n');
      typedDuringDownload('Typed 1.md', 'phone\n1\n2\n3\n');
      const [r] = await phone.sync();
      expect([r!.pulled, r!.merged, r!.conflicts]).toEqual([0, 1, []]);
      expect(phone.files.text('Typed 1.md')).toBe('phone\n1\n2\n3\nlaptop\n');
      expect(await remoteFile('marcel', 'Typed 1.md')).toBe('phone\n1\n2\n3\nlaptop\n');
    });

    it('merges what was typed while the version to merge with downloaded', async () => {
      await remoteChange('Typed 2.md', '1\n2\n3\n4\n5\n', '1\n2\n3\n4\n5\nlaptop\n');
      phone.files.set('Typed 2.md', 'phone\n1\n2\n3\n4\n5\n');
      typedDuringDownload('Typed 2.md', 'phone\n1\n2\nmore\n3\n4\n5\n');
      const [r] = await phone.sync();
      expect([r!.merged, r!.conflicts]).toEqual([1, []]);
      const merged = 'phone\n1\n2\nmore\n3\n4\n5\nlaptop\n';
      expect(phone.files.text('Typed 2.md')).toBe(merged);
      expect(await remoteFile('marcel', 'Typed 2.md')).toBe(merged);
    });

    it('keeps it in a conflict copy where it overlaps', async () => {
      await remoteChange('Typed 3.md', 'one\n', 'laptop\n');
      typedDuringDownload('Typed 3.md', 'phone\n');
      const [r] = await phone.sync();
      const copy = conflictPath('Typed 3.md', 'marcel', new Date('2026-11-21T12:00:00Z'));
      expect(r!.conflicts).toEqual([copy]);
      expect(phone.files.text('Typed 3.md')).toBe('laptop\n');
      expect(phone.files.text(copy)).toBe('phone\n');
    });

    it('keeps a note created under the name of one that was downloading', async () => {
      marcel.files.set('Typed 4.md', 'laptop\n');
      await marcel.sync();
      typedDuringDownload('Typed 4.md', 'phone\n');
      const [r] = await phone.sync();
      expect(r!.conflicts).toHaveLength(1);
      expect(phone.files.text(r!.conflicts[0]!)).toBe('phone\n');
    });

    it('leaves no out-of-date conflict copy when it changed while the copy was written', async () => {
      await remoteChange('Typed 5.md', 'one\n', 'laptop\n');
      phone.files.set('Typed 5.md', 'phone\n');
      const write = phone.files.write.bind(phone.files);
      phone.files.write = async (path, data) => {
        phone.files.write = write;
        const st = await write(path, data);
        phone.files.set('Typed 5.md', 'phone, and more\n');
        return st;
      };
      const [r] = await phone.sync();
      expect(r!.conflicts).toHaveLength(1);
      expect(phone.files.text(r!.conflicts[0]!)).toBe('phone, and more\n');
      expect(phone.files.paths().filter((p) => p.startsWith('Typed 5 (conflict'))).toEqual(r!.conflicts);
    });

    it('does not delete a file edited after the scan', async () => {
      // The first file is in the base before the second, so its download comes before the delete.
      await remoteChange('Typed 6a.md', 'one\n', 'one\n');
      await remoteChange('Typed 6b.md', 'one\n', 'one\n');
      marcel.files.set('Typed 6a.md', 'laptop\n');
      await marcel.files.remove('Typed 6b.md');
      await marcel.sync();
      typedDuringDownload('Typed 6b.md', 'phone\n');
      const [r] = await phone.sync();
      expect([r!.pulled, r!.deletedLocally]).toEqual([1, 0]);
      expect(phone.files.text('Typed 6b.md')).toBe('phone\n');
      expect(await remoteFile('marcel', 'Typed 6b.md')).toBe('phone\n');
    });

    it('gives up without an error on one that never rests, and takes it at the next sync', async () => {
      await remoteChange('Typed 7.md', '1\n2\n3\n', '1\n2\n3\nlaptop\n');
      let n = 0;
      const typing = async () => {
        phone.files.set('Typed 7.md', `phone ${++n}\n1\n2\n3\n`);
        phone.beforeBlob = typing;
      };
      phone.beforeBlob = typing;
      const [r] = await phone.sync();
      phone.beforeBlob = null;
      expect(n).toBeGreaterThan(1);
      expect([r!.merged, r!.conflicts]).toEqual([0, []]);
      expect(phone.files.text('Typed 7.md')).toBe(`phone ${n}\n1\n2\n3\n`);
      await phone.sync();
      expect(phone.files.text('Typed 7.md')).toBe(`phone ${n}\n1\n2\n3\nlaptop\n`);
    });
  });

  it('leaves a live note to the service, and records its base once file and Git agree', async () => {
    marcel.files.set('Live note.md', 'a\n');
    await marcel.sync();
    await phone.sync();
    // Live on the laptop: the editor saved the live text, and the service committed it
    // (here through the phone, as the service's commit would land).
    marcel.live.add('Live note.md');
    marcel.files.set('Live note.md', 'a\nlive\n');
    phone.files.set('Live note.md', 'a\nlive, and more\n');
    await phone.sync();
    // What the service holds for the note: the laptop's sync must not send its own text.
    const [whileLive] = await marcel.sync();
    expect(whileLive!.conflicts).toEqual([]);
    expect(whileLive!.pulled).toBe(0);
    expect(marcel.files.text('Live note.md')).toBe('a\nlive\n');
    expect(await remoteFile('marcel', 'Live note.md')).toBe('a\nlive, and more\n');

    // The note left live with the service's text in the file: nothing to send, the base moves.
    const sends = marcel.changeRequests;
    marcel.live.delete('Live note.md');
    marcel.files.set('Live note.md', 'a\nlive, and more\n');
    const [after] = await marcel.sync();
    expect([after!.pulled, after!.pushed, after!.conflicts.length]).toEqual([0, 0, 0]);
    expect(marcel.changeRequests).toBe(sends);
    marcel.files.set('Live note.md', 'a\nlive, and more\nlater\n');
    await marcel.sync();
    expect(marcel.changeRequests).toBe(sends + 1);
    expect(await remoteFile('marcel', 'Live note.md')).toBe('a\nlive, and more\nlater\n');
  });

  it('sends a new note that is live and still empty, which its live document never writes', async () => {
    marcel.files.set('Empty new note.md', '');
    marcel.live.add('Empty new note.md');
    const [r] = await marcel.sync();
    expect(r!.pushed).toBeGreaterThan(0);
    expect(await remoteFile('marcel', 'Empty new note.md')).toBe('');
    await phone.sync();
    expect(phone.files.text('Empty new note.md')).toBe('');
    // Once on the service it is the live document's again: the sync leaves it alone.
    marcel.files.set('Empty new note.md', 'typed live\n');
    await marcel.sync();
    expect(await remoteFile('marcel', 'Empty new note.md')).toBe('');
    marcel.live.delete('Empty new note.md');
    await marcel.files.remove('Empty new note.md');
    await marcel.sync();
    await phone.sync();
  });

  it('reads the tree again when a file changed between its tree read and its blob read', async () => {
    await marcel.sync();
    await phone.sync();
    phone.files.set('Embedded.md', '![[photo.jpg]]\n');
    await phone.sync();
    // While the laptop pulls the note, the phone's next change to it lands.
    marcel.beforeBlob = async () => {
      phone.files.set('Embedded.md', '![[photo.jpg]]\nA caption.\n');
      await phone.sync();
    };
    const [r] = await marcel.sync();
    expect(marcel.files.text('Embedded.md')).toBe('![[photo.jpg]]\nA caption.\n');
    expect(r!.conflicts).toEqual([]);
  });

  it('does not bring back a new note renamed right after typing in it live', async () => {
    await marcel.sync();
    // The laptop's live document wrote the new note into the working copy (here through the
    // phone, as the service's write would land); the laptop never synced it.
    phone.files.set('Draft.md', 'typed live\n');
    await phone.sync();
    // The laptop renamed it while live: the file is at its new name, live under it, and
    // the note left live under the old name with exactly that text.
    marcel.files.set('Final.md', 'typed live\n');
    marcel.live.add('Final.md');
    marcel.renames.push(['Draft.md', 'Final.md']);
    marcel.liveBases.set('Draft.md', await gitBlobSha(new TextEncoder().encode('typed live\n')));
    const [r] = await marcel.sync();
    expect(r!.pulled).toBe(0);
    expect(marcel.files.text('Draft.md')).toBeUndefined();
    expect(await remoteFile('marcel', 'Draft.md')).toBeNull();
    await phone.sync();
    expect(phone.files.text('Draft.md')).toBeUndefined();
    marcel.live.delete('Final.md');
    marcel.liveBases.clear();
    await marcel.files.remove('Final.md');
    await marcel.sync();
  });

  it("deletes a note typed in live just before, but lets someone else's later edit win", async () => {
    marcel.files.set('Typed.md', 'a\n');
    marcel.files.set('Theirs.md', 'a\n');
    await marcel.sync();
    await phone.sync();
    // The laptop typed live in both (written into the working copy), then deleted both.
    phone.files.set('Typed.md', 'a\nlive\n');
    phone.files.set('Theirs.md', 'a\nlive\n');
    await phone.sync();
    const sha = await gitBlobSha(new TextEncoder().encode('a\nlive\n'));
    marcel.liveBases.set('Typed.md', sha);
    marcel.liveBases.set('Theirs.md', sha);
    // Someone else changed one of them after the laptop's live text.
    phone.files.set('Theirs.md', 'a\nlive\ntheirs\n');
    await phone.sync();
    await marcel.files.remove('Typed.md');
    await marcel.files.remove('Theirs.md');
    await marcel.sync();
    expect(await remoteFile('marcel', 'Typed.md')).toBeNull();
    expect(marcel.files.text('Theirs.md')).toBe('a\nlive\ntheirs\n');
    expect(await remoteFile('marcel', 'Theirs.md')).toBe('a\nlive\ntheirs\n');
    marcel.liveBases.clear();
  });

  let roMount = 0;

  it("keeps a recipient's edit in a read-only share as a local conflict copy, uploading nothing", async () => {
    marcel.files.set('Projects/Plan/Plan.md', 'a\nb\nc\n');
    await marcel.sync();
    const share = await marcel.api.createShare((await marcel.api.me()).repos[0]!.id, 'Projects/Plan', 'anna', 'ro');
    roMount = (await anna.api.mountShare(share.id, anna.vaultId, 'Plan')).id;
    await anna.sync();
    expect(anna.files.text('Plan/Plan.md')).toBe('a\nb\nc\n');

    anna.files.set('Plan/Plan.md', 'A\nb\nc\n');
    marcel.files.set('Projects/Plan/Plan.md', 'a\nb\nC\n');
    await marcel.sync();
    const before = await commits();
    const [, ro] = await anna.sync();
    const copy = `Plan/${conflictPath('Plan.md', 'anna', new Date('2026-11-21T12:00:00Z'))}`;
    expect(ro!.conflicts).toEqual([copy]);
    expect(ro!.pushed).toBe(0);
    expect(anna.files.text('Plan/Plan.md')).toBe('a\nb\nC\n');
    expect(anna.files.text(copy)).toBe('A\nb\nc\n');
    expect(await commits()).toBe(before);
  });

  it('takes the vault’s settings on a device’s first sync, and merges or copies notes as before', async () => {
    const vaultApp = '{"showLineNumber":true}';
    const vaultPlugin = 'the vault’s build';
    marcel.files.set('.obsidian/app.json', vaultApp);
    marcel.files.set('.obsidian/community-plugins.json', '["vault-colab"]\n');
    marcel.files.set('.obsidian/plugins/vault-colab/main.js', vaultPlugin);
    marcel.files.set('Journal.md', 'laptop\n');
    await marcel.sync();

    // A phone with Obsidian, BRAT and the plugin, as it is before its first sync.
    const tablet = new Device('marcel');
    await tablet.login('marcel-password');
    tablet.vaultId = marcel.vaultId;
    tablet.files.set('.obsidian/app.json', '{}');
    tablet.files.set('.obsidian/community-plugins.json', '["obsidian42-brat","vault-colab"]\n');
    tablet.files.set('.obsidian/plugins/vault-colab/main.js', 'a newer build');
    tablet.files.set('.obsidian/plugins/obsidian42-brat/main.js', 'brat');
    tablet.files.set('Journal.md', 'tablet\n');

    const [r] = await tablet.sync();
    expect(r!.replaced.sort()).toEqual(
      ['.obsidian/app.json', '.obsidian/community-plugins.json', '.obsidian/plugins/vault-colab/main.js'].sort(),
    );
    expect(tablet.files.text('.obsidian/app.json')).toBe(vaultApp);
    expect(tablet.files.text('.obsidian/community-plugins.json')).toBe('["vault-colab"]\n');
    expect(tablet.files.text('.obsidian/plugins/vault-colab/main.js')).toBe(vaultPlugin);
    // What only the device has goes up, and a note stays work: both versions kept.
    expect(await remoteFile('marcel', '.obsidian/plugins/obsidian42-brat/main.js')).toBe('brat');
    const copy = conflictPath('Journal.md', 'marcel', new Date('2026-11-21T12:00:00Z'));
    expect(r!.conflicts).toEqual([copy]);
    expect(tablet.files.paths().filter((p) => p.startsWith('.obsidian/') && p.includes('(conflict'))).toEqual([]);
    expect(await remoteFile('marcel', '.obsidian/community-plugins.json')).toBe('["vault-colab"]\n');

    // Only the first sync: after it, the device's settings change the vault's like any file.
    tablet.files.set('.obsidian/app.json', '{"vimMode":true}');
    const [later] = await tablet.sync();
    expect(later!.replaced).toEqual([]);
    expect(await remoteFile('marcel', '.obsidian/app.json')).toBe('{"vimMode":true}');
  });

  it('removes a revoked share with no local changes, keeping no copy', async () => {
    const copy = anna.files.paths().find((p) => p.startsWith('Plan/Plan (conflict'))!;
    await anna.files.remove(copy);
    await anna.sync();
    const share = (await marcel.api.me()).shares_owned.find((s) => s.path === 'Projects/Plan/')!;
    await marcel.api.deleteShare(share.id);

    const [, gone] = await anna.sync();
    expect(gone!.gone).toBe(true);
    expect(anna.files.paths().filter((p) => p.startsWith('Plan'))).toEqual([]);
    expect((await anna.api.me()).vaults[0]!.mounts.some((m) => m.id === roMount)).toBe(false);
  });

  it('leaves out names that differ only in letter case, and syncs the rest', async () => {
    marcel.files.set('Bulk/1.MD', 'shouting\n');
    marcel.files.set('Fine.md', 'fine\n');
    const [r] = await marcel.sync();
    expect(r!.caseCollisions.sort()).toEqual(['Bulk/1.MD', 'Bulk/1.md']);
    expect(await remoteFile('marcel', 'Fine.md')).toBe('fine\n');
    expect(await remoteFile('marcel', 'Bulk/1.MD')).toBeNull();
    expect(await remoteFile('marcel', 'Bulk/1.md')).toBe('1\n');

    await marcel.files.remove('Bulk/1.MD');
    const [clean] = await marcel.sync();
    expect(clean!.caseCollisions).toEqual([]);
  });
});

describe('recordRename', () => {
  it('joins a chain of renames and drops one that comes back', () => {
    let p = recordRename([], 'a.md', 'b.md');
    p = recordRename(p, 'x.md', 'y.md');
    p = recordRename(p, 'b.md', 'c.md');
    expect(p).toEqual([
      ['x.md', 'y.md'],
      ['a.md', 'c.md'],
    ]);
    expect(recordRename(p, 'y.md', 'x.md')).toEqual([['a.md', 'c.md']]);
  });

  it('leaves nothing behind for a folder rename that was reverted', () => {
    let p: [string, string][] = [];
    for (const f of ['Packing.md', 'Route.md']) p = recordRename(p, `Trip/${f}`, `Journey/${f}`);
    for (const f of ['Packing.md', 'Route.md']) p = recordRename(p, `Journey/${f}`, `Trip/${f}`);
    expect(p).toEqual([]);
  });
});

describe('large files, uploaded raw', () => {
  const binary = (size: number, seed: number) => {
    const data = new Uint8Array(size);
    for (let i = 0; i < size; i++) data[i] = (i * seed) % 256;
    return data;
  };
  const same = (a: Uint8Array | undefined, b: Uint8Array) => a !== undefined && Buffer.from(a).equals(Buffer.from(b));
  const remoteBytes = async (path: string) => {
    const clone = join(root, 'clones', `${repoIds.marcel}.git`);
    return new Uint8Array((await git(['show', `refs/vault-colab/work:${path}`], { cwd: clone })).stdout);
  };

  beforeAll(async () => {
    await marcel.sync();
    await phone.sync();
    marcel.maxInlineBytes = 1000;
    phone.maxInlineBytes = 1000;
  });
  afterAll(() => {
    marcel.maxInlineBytes = null;
    phone.maxInlineBytes = null;
  });

  it('uploads a file above the inline limit, after a small one that goes inline', async () => {
    const photo = binary(50_000, 7);
    marcel.files.write('Large/photo.jpg', photo);
    marcel.files.set('Large/Caption.md', 'a photo\n');
    const [uploads, requests] = [marcel.uploads, marcel.changeRequests];
    await marcel.sync();
    expect(marcel.uploads - uploads).toBe(1);
    expect(marcel.changeRequests - requests).toBe(2);
    expect(same(await remoteBytes('Large/photo.jpg'), photo)).toBe(true);
    expect(await remoteFile('marcel', 'Large/Caption.md')).toBe('a photo\n');
    await phone.sync();
    expect(same(phone.files.files.get('Large/photo.jpg')?.data, photo)).toBe(true);
    // Nothing left to upload: the base took the file.
    await marcel.sync();
    expect(marcel.uploads - uploads).toBe(1);
  });

  it('uploads the new content of a renamed file, and a conflict copy of a large one', async () => {
    const edited = binary(60_000, 11);
    await marcel.rename('Large/photo.jpg', 'Large/renamed.jpg');
    marcel.files.write('Large/renamed.jpg', edited);
    await marcel.sync();
    expect(same(await remoteBytes('Large/renamed.jpg'), edited)).toBe(true);
    expect(await remoteFile('marcel', 'Large/photo.jpg')).toBeNull();
    await phone.sync();

    const laptop = binary(40_000, 13);
    const fromPhone = binary(45_000, 17);
    marcel.files.write('Large/renamed.jpg', laptop);
    phone.files.write('Large/renamed.jpg', fromPhone);
    await marcel.sync();
    const uploads = phone.uploads;
    const [r] = await phone.sync();
    expect(r!.conflicts).toHaveLength(1);
    expect(phone.uploads - uploads).toBe(1);
    const copy = r!.conflicts[0]!;
    expect(same(await remoteBytes(copy), fromPhone)).toBe(true);
    expect(same(await remoteBytes('Large/renamed.jpg'), laptop)).toBe(true);
  });

  it('leaves a file that changed after the scan for the next sync, which sends it as it is then', async () => {
    marcel.files.write('Large/first.bin', binary(20_000, 3));
    marcel.files.write('Large/second.bin', binary(20_000, 5));
    const later = binary(30_000, 19);
    marcel.beforeUpload = () => marcel.files.write('Large/second.bin', later);
    await marcel.sync();
    expect(await remoteFile('marcel', 'Large/first.bin')).not.toBeNull();
    expect(await remoteFile('marcel', 'Large/second.bin')).toBeNull();
    await marcel.sync();
    expect(same(await remoteBytes('Large/second.bin'), later)).toBe(true);
  });

  it('uploads again when the service no longer holds an upload, as after its restart', async () => {
    const changes = marcel.api.changes.bind(marcel.api);
    let refused = 0;
    marcel.api.changes = async (id, request) => {
      if (refused++ === 0) throw new ApiError(409, { error: 'upload_missing', message: 'upload again', paths: [] });
      return changes(id, request);
    };
    const video = binary(70_000, 23);
    marcel.files.write('Large/video.mp4', video);
    const uploads = marcel.uploads;
    try {
      await marcel.sync();
    } finally {
      marcel.api.changes = changes;
    }
    expect(marcel.uploads - uploads).toBe(2);
    expect(same(await remoteBytes('Large/video.mp4'), video)).toBe(true);
  });
});

describe('large files, sent in pieces', () => {
  const random = (size: number) => new Uint8Array(randomBytes(size));
  const inWork = async (owner: string, path: string) => {
    const clone = join(root, 'clones', `${repoIds[owner]}.git`);
    return (await git(['show', `refs/vault-colab/work:${path}`], { cwd: clone })).stdout;
  };

  beforeAll(async () => {
    await marcel.sync();
    for (const d of [marcel, anna]) {
      d.maxInlineBytes = 1000;
      d.pieceBytes = 10_000;
    }
  });
  afterAll(() => {
    for (const d of [marcel, anna]) {
      d.maxInlineBytes = null;
      d.pieceBytes = null;
    }
  });

  it('sends no more than a piece in a request, and tells how far it is', async () => {
    const film = random(34_567);
    marcel.files.write('Pieces/film.mp4', film);
    marcel.pieces = [];
    const told: Transfer[] = [];
    marcel.progress = (t) => told.push(t);
    await marcel.sync();
    marcel.progress = null;
    expect(marcel.pieces).toEqual([10_000, 10_000, 10_000, 4_567]);
    expect(told.map((t) => t.done)).toEqual([0, 10_000, 20_000, 30_000]);
    expect(told[0]).toMatchObject({ direction: 'send', vaultPath: 'Pieces/film.mp4', size: 34_567 });
    expect(Buffer.from(film).equals(await inWork('marcel', 'Pieces/film.mp4'))).toBe(true);
  });

  it('goes on where it stopped, at the next sync, with the notes there already', async () => {
    const film = random(50_000);
    marcel.files.write('Pieces/long.mp4', film);
    marcel.files.set('Pieces/Note.md', 'typed just now\n');
    marcel.pieces = [];
    marcel.offlineAfterPieces = 2;
    await expect(marcel.sync()).rejects.toThrow('offline');
    marcel.offlineAfterPieces = null;
    expect(await remoteFile('marcel', 'Pieces/Note.md')).toBe('typed just now\n');
    expect(await remoteFile('marcel', 'Pieces/long.mp4')).toBeNull();
    marcel.pieces = [];
    await marcel.sync();
    // The first one asks where to go on; three were left.
    expect(marcel.pieces).toHaveLength(4);
    expect(Buffer.from(film).equals(await inWork('marcel', 'Pieces/long.mp4'))).toBe(true);
  });

  it('starts over when the service lost its part, as after a restart', async () => {
    const film = random(45_000);
    marcel.files.write('Pieces/again.mp4', film);
    const before = marcel.pieces.length;
    marcel.offlineAfterPieces = before + 3;
    await expect(marcel.sync()).rejects.toThrow('offline');
    marcel.offlineAfterPieces = null;
    await service.uploads.clear();
    await marcel.sync();
    expect(Buffer.from(film).equals(await inWork('marcel', 'Pieces/again.mp4'))).toBe(true);
  });

  it('replaces the only file of a shared folder by a large one under another name', async () => {
    marcel.files.set('Single/only.md', 'one\n');
    await marcel.sync();
    const me = await marcel.api.me();
    const share = await marcel.api.createShare(me.repos[0]!.id, 'Single', 'anna', 'rw');
    await anna.api.mountShare(share.id, anna.vaultId, 'Single');
    await anna.sync();
    const photo = random(25_000);
    await anna.files.remove('Single/only.md');
    anna.files.write('Single/photo.jpg', photo);
    await anna.sync();
    expect(Buffer.from(photo).equals(await inWork('marcel', 'Single/photo.jpg'))).toBe(true);
    expect(await remoteFile('marcel', 'Single/only.md')).toBeNull();
  });
});

describe('large files, downloaded in pieces', () => {
  const PIECE = 10_000;
  const random = (size: number) => new Uint8Array(randomBytes(size));
  const same = (a: Uint8Array | undefined, b: Uint8Array) => a !== undefined && Buffer.from(a).equals(Buffer.from(b));
  const INCOMING = '.obsidian/plugins/vault-colab/state/incoming/';
  const incoming = (d: Device) => d.files.paths().filter((p) => p.startsWith(INCOMING));

  beforeAll(async () => {
    for (const d of [marcel, phone]) {
      d.maxInlineBytes = 1000;
      d.pieceBytes = PIECE;
    }
    await marcel.sync();
    await phone.sync();
  });
  afterAll(() => {
    for (const d of [marcel, phone]) {
      d.maxInlineBytes = null;
      d.pieceBytes = null;
    }
  });

  it('takes a new file and a new version of it, a piece at a time, and leaves nothing behind', async () => {
    const told: Transfer[] = [];
    phone.progress = (t) => told.push(t);
    for (const size of [34_567, 2 * PIECE]) {
      const film = random(size);
      marcel.files.write('Down/film.mp4', film);
      await marcel.sync();
      phone.parts = [];
      const [r] = await phone.sync();
      expect(r!.pulled).toBe(1);
      expect(r!.conflicts).toEqual([]);
      expect(Math.max(...phone.parts)).toBe(PIECE);
      expect(phone.parts.reduce((a, b) => a + b, 0)).toBe(size);
      expect(same(phone.files.files.get('Down/film.mp4')?.data, film)).toBe(true);
      expect(incoming(phone)).toEqual([]);
    }
    phone.progress = null;
    expect(told[1]).toEqual({ direction: 'receive', vaultPath: 'Down/film.mp4', done: PIECE, size: 34_567 });
    // Both sides agree: nothing goes either way.
    expect((await phone.sync())[0]).toMatchObject({ pulled: 0, pushed: 0 });
  });

  it('goes on where it stopped, at the next sync', async () => {
    const film = random(5 * PIECE);
    marcel.files.write('Down/long.mp4', film);
    await marcel.sync();
    phone.parts = [];
    phone.offlineAfterParts = 3;
    await expect(phone.sync()).rejects.toThrow('offline');
    phone.offlineAfterParts = null;
    expect(phone.files.files.has('Down/long.mp4')).toBe(false);
    phone.parts = [];
    await phone.sync();
    expect(phone.parts).toEqual([PIECE, PIECE]);
    expect(same(phone.files.files.get('Down/long.mp4')?.data, film)).toBe(true);
  });

  it('fetches a file again that was written wrong, and never lets a damaged one into the vault', async () => {
    const film = random(3 * PIECE);
    marcel.files.write('Down/damaged.mp4', film);
    await marcel.sync();
    const append = phone.files.append.bind(phone.files);
    let left = 1;
    phone.files.append = async (path, data) => append(path, left-- > 0 ? random(data.byteLength) : data);
    await phone.sync();
    expect(same(phone.files.files.get('Down/damaged.mp4')?.data, film)).toBe(true);

    marcel.files.write('Down/hopeless.mp4', random(3 * PIECE));
    await marcel.sync();
    phone.files.append = async (path, data) => append(path, random(data.byteLength));
    await expect(phone.sync()).rejects.toThrow('damaged');
    expect(phone.files.files.has('Down/hopeless.mp4')).toBe(false);
    phone.files.append = append;
    await phone.sync();
    expect(phone.files.files.has('Down/hopeless.mp4')).toBe(true);
  });

  it('keeps both versions when two devices replaced the same large file', async () => {
    marcel.files.write('Down/both.mp4', random(2 * PIECE + 1));
    await marcel.sync();
    await phone.sync();
    const [laptop, mine] = [random(3 * PIECE), random(4 * PIECE)];
    marcel.files.write('Down/both.mp4', laptop);
    phone.files.write('Down/both.mp4', mine);
    await marcel.sync();
    const [r] = await phone.sync();
    expect(r!.conflicts).toHaveLength(1);
    expect(same(phone.files.files.get('Down/both.mp4')?.data, laptop)).toBe(true);
    expect(same(phone.files.files.get(r!.conflicts[0]!)?.data, mine)).toBe(true);
    await marcel.sync();
    expect(same(marcel.files.files.get(r!.conflicts[0]!)?.data, mine)).toBe(true);
    expect(incoming(phone)).toEqual([]);
  });

  it('takes nothing from a file that changed while its new version came', async () => {
    marcel.files.write('Down/busy.mp4', random(2 * PIECE + 1));
    await marcel.sync();
    await phone.sync();
    const [laptop, mine] = [random(3 * PIECE), random(3 * PIECE)];
    marcel.files.write('Down/busy.mp4', laptop);
    await marcel.sync();
    phone.beforeBlob = async () => void (await phone.files.write('Down/busy.mp4', mine));
    const [r] = await phone.sync();
    expect(same(phone.files.files.get('Down/busy.mp4')?.data, laptop)).toBe(true);
    expect(same(phone.files.files.get(r!.conflicts[0]!)?.data, mine)).toBe(true);
  });

  it('puts the old file back when the new one cannot take its place', async () => {
    const before = random(2 * PIECE + 1);
    marcel.files.write('Down/refused.mp4', before);
    await marcel.sync();
    await phone.sync();
    marcel.files.write('Down/refused.mp4', random(3 * PIECE));
    await marcel.sync();
    const rename = phone.files.rename.bind(phone.files);
    phone.files.rename = async (from, to) => {
      if (to === 'Down/refused.mp4' && !from.endsWith('.old')) throw new Error('not allowed');
      return rename(from, to);
    };
    await expect(phone.sync()).rejects.toThrow('not allowed');
    expect(same(phone.files.files.get('Down/refused.mp4')?.data, before)).toBe(true);
    phone.files.rename = rename;
    await phone.sync();
    expect((await marcel.sync())[0]).toMatchObject({ deletedLocally: 0, conflicts: [] });
  });
});

describe("the service's maximum file size", () => {
  it('skips a larger file and syncs the rest', async () => {
    marcel.files.set('Media/big.bin', 'x'.repeat(1024 * 1024 + 1));
    marcel.files.set('Media/small.bin', 'y'.repeat(1024 * 1024));
    const [r] = await marcel.sync();
    expect(r!.skipped).toEqual(['Media/big.bin']);
    expect(await remoteFile('marcel', 'Media/small.bin')).toHaveLength(1024 * 1024);
    expect(await remoteFile('marcel', 'Media/big.bin')).toBeNull();
  });
});

describe('a vault that moves to another repo', () => {
  it('uploads its files to the new repo instead of deleting them on the device', async () => {
    // The new root mount must not take over the old one's id, and with it the
    // device's sync state for the old repo, where every file has a base.
    const device = new Device('anna');
    await device.login('anna-password');
    const ids: number[] = [];
    for (const name of ['anna-old', 'anna-new']) {
      remotes[name] = join(root, `${name}.git`);
      await git(['init', '--quiet', '--bare', '--initial-branch=main', remotes[name]!]);
      const repo = await device.api.createRepo({ url: remotes[name]!, branch: 'main', auth_kind: 'none' });
      await device.api.verifyRepo(repo.id);
      ids.push(repo.id);
      repoIds[name] = repo.id;
    }
    const vault = await device.api.createVault('Moving');
    device.vaultId = vault.id;
    await device.api.setRoot(vault.id, ids[0]!);
    device.files.set('Notes/Keep.md', 'keep me\n');
    await device.sync();
    expect(await remoteFile('anna-old', 'Notes/Keep.md')).toBe('keep me\n');

    await device.api.setRoot(vault.id, ids[1]!);
    const [r] = await device.sync();
    expect(r!.deletedLocally).toBe(0);
    expect(device.files.text('Notes/Keep.md')).toBe('keep me\n');
    expect(await remoteFile('anna-new', 'Notes/Keep.md')).toBe('keep me\n');
  });
});

describe('paths from the service', () => {
  it('never writes one that fails the path check, and names it', async () => {
    // A service that still sends what an owner's crafted tree holds.
    const text = new TextEncoder();
    const blobs = new Map<string, Uint8Array>();
    const file = async (path: string, content: string) => {
      const data = text.encode(content);
      const sha = await gitBlobSha(data);
      blobs.set(sha, data);
      return { path, sha, size: data.byteLength };
    };
    const files = [
      await file('Note.md', '# Note\n'),
      await file('../Escape.md', 'outside the folder\n'),
      await file('.git/config', '[core]\n'),
      await file('back\\slash.md', 'x\n'),
    ];
    const api: SyncApi = {
      tree: async () => ({ head: 'a'.repeat(40), files, unsaved: [], ignore: '' }),
      blob: async (_mount, sha) => blobs.get(sha)!,
      blobPart: async (_mount, sha, offset, length) => blobs.get(sha)!.slice(offset, offset + length),
      upload: async () => {
        throw new Error('nothing to send');
      },
      changes: async () => {
        throw new Error('nothing to send');
      },
    };
    const vault: VaultInfo = {
      id: 1,
      name: 'V',
      mounts: [{ id: 7, kind: 'share', name: 'Trip', mode: 'rw', shared_by: 'eve', repo_id: null, state: 'active' }],
    };
    const local = new MemoryFiles();
    const engine = new SyncEngine(local, api, new MemoryState(), parseYaml);
    const [ctx] = mountContexts(vault, {
      configDir: '.obsidian',
      pluginDir: '.obsidian/plugins/vault-colab',
      username: 'anna',
      renames: [],
    });
    const r = await engine.syncMount(ctx!);
    expect(local.paths()).toEqual(['Trip/Note.md']);
    expect(r.pulled).toBe(1);
    expect(r.refusedPaths.sort()).toEqual(['Trip/../Escape.md', 'Trip/.git/config', 'Trip/back\\slash.md']);
  });
});
