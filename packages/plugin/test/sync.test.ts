import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { conflictPath, gitBlobSha, syncLimits, type VaultInfo } from '@vault-collab/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { bootstrapAdmin, createApp } from '../../service/src/app.ts';
import type { Config } from '../../service/src/config.ts';
import { Db } from '../../service/src/db.ts';
import { git } from '../../service/src/git/exec.ts';
import { ApiClient, type Transport } from '../src/api.ts';
import { ApiError } from '../src/api-error.ts';
import { sharedFolders } from '../src/shares.ts';
import { mountContexts, recordRename, renamesToKeep } from '../src/sync/contexts.ts';
import { SyncEngine } from '../src/sync/engine.ts';
import { ignoreMatcher } from '../src/sync/ignore.ts';
import { mergeText } from '../src/sync/merge.ts';
import type { MountResult, SyncApi, Transfer } from '../src/sync/types.ts';
import { MemoryFiles, MemoryState, random, same } from './memory.ts';

let root: string;
let db: Db;
let transport: Transport;
let service: ReturnType<typeof createApp>;
const remotes: Record<string, string> = {};
/** By the name of the remote. */
const repoIds: Record<string, number> = {};

class Device {
  readonly files = new MemoryFiles();
  readonly state = new MemoryState();
  readonly api: ApiClient;
  readonly engine: SyncEngine;
  readonly username: string;
  vaultId = 0;
  renames: [string, string][] = [];
  /** Gives an error for requests with changes, as if the device goes offline during a sync. */
  offlineForCommits = false;
  changeRequests = 0;
  /** Requests for one file, and for a group of files. */
  blobRequests = 0;
  groupRequests = 0;
  /** The files that this device uploaded as raw bytes. */
  uploads = 0;
  /** The number of bytes of each piece that this device sent. */
  pieces: number[] = [];
  /** Gives an error for all the pieces after this total number, as if the device goes offline. */
  offlineAfterPieces: number | null = null;
  /** The number of bytes of each piece that this device asked for. */
  parts: number[] = [];
  /** Gives an error for all the other pieces after this number, as if the device goes offline. */
  offlineAfterParts: number | null = null;
  /** It replaces the value of the service. Thus small files can test pieces. */
  pieceBytes: number | null = null;
  /** Runs one time before the next upload of this device. */
  beforeUpload: (() => void) | null = null;
  /** It replaces the value of the service. Thus small files can test uploads. */
  maxInlineBytes: number | null = null;
  maxCommitBytes: number | null = null;
  /** Runs one time before the next blob read of this device, alone or in a group, to let a change of a different device come in between. */
  beforeBlob: (() => Promise<void>) | null = null;
  /** The vault paths of notes that are live on this device now. */
  readonly live = new Set<string>();
  /** The setting "Largest file this device syncs". */
  maxFileBytes: number | null = null;
  progress: ((t: Transfer) => void) | null = null;
  ignore = '';
  /** The liveBases of the plugin. */
  readonly liveBases = new Map<string, string>();
  /** The setting "Ask before more deletions than". */
  maxDeletions: number | undefined = undefined;
  /** The answers of the user to held deletions, as vault paths. */
  readonly approved = new Set<string>();
  readonly restore = new Set<string>();

  constructor(username: string) {
    this.username = username;
    this.api = new ApiClient(
      'http://vault-collab.test',
      null,
      async (req) => {
        const part = /[?&]length=(\d+)/.exec(req.url);
        if (part) {
          if (this.offlineAfterParts !== null && this.parts.length >= this.offlineAfterParts)
            return Promise.reject(new Error('offline'));
          this.parts.push(Number(part[1]));
        }
        if (req.url.includes('/blob/')) this.blobRequests++;
        if (req.url.includes('/blobs?')) this.groupRequests++;
        if ((req.url.includes('/blob/') || req.url.includes('/blobs?')) && this.beforeBlob) {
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

  async rename(from: string, to: string) {
    await this.files.rename(from, to);
    this.renames.push([from, to]);
  }

  async save(): Promise<number> {
    const me = await this.api.me();
    const vault = me.vaults.find((v) => v.id === this.vaultId)!;
    let saved = 0;
    for (const m of vault.mounts) if (m.mode === 'rw') saved += (await this.api.save(m.id)).saved;
    return saved;
  }

  /** Throws the error of the first mount at the end. */
  async sync(): Promise<MountResult[]> {
    const me = await this.api.me();
    const vault = me.vaults.find((v) => v.id === this.vaultId)!;
    const synced = this.renames.length;
    const limits = syncLimits(me.limits);
    if (this.maxInlineBytes !== null) limits.maxInlineBytes = this.maxInlineBytes;
    if (this.maxCommitBytes !== null) limits.maxCommitBytes = this.maxCommitBytes;
    if (this.pieceBytes !== null) limits.pieceBytes = this.pieceBytes;
    const contexts = mountContexts(vault, {
      limits,
      deviceMaxFileBytes: this.maxFileBytes,
      configDir: '.obsidian',
      pluginDir: '.obsidian/plugins/vault-collab',
      username: this.username,
      renames: [...this.renames],
      live: (p) => this.live.has(p),
      ignored: ignoreMatcher(this.ignore),
      liveBase: (p) => this.liveBases.get(p) ?? null,
      progress: (t) => this.progress?.(t),
      maxDeletions: this.maxDeletions,
      approvedDeletion: (p) => this.approved.has(p),
      restoreDeletion: (p) => this.restore.has(p),
      ownShares: sharedFolders(vault, me.shares_owned).byYou,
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

/** The file in the working copy, saved or not saved. */
async function remoteFile(owner: string, path: string): Promise<string | null> {
  try {
    const clone = join(root, 'clones', `${repoIds[owner]}.git`);
    return (await git(['show', `refs/vault-collab/work:${path}`], { cwd: clone })).stdout.toString();
  } catch {
    return null;
  }
}

/** The file on the branch on the Git host. */
async function savedFile(owner: string, path: string): Promise<string | null> {
  try {
    return (await git(['show', `main:${path}`], { cwd: remotes[owner]! })).stdout.toString();
  } catch {
    return null;
  }
}

/** A push from a different Git client. Null deletes a file. */
async function pushFromOutside(owner: string, files: Record<string, string | null>): Promise<void> {
  const cwd = remotes[owner]!;
  const id = { GIT_AUTHOR_NAME: 'O', GIT_AUTHOR_EMAIL: 'o@x', GIT_COMMITTER_NAME: 'O', GIT_COMMITTER_EMAIL: 'o@x' };
  // Without a checkout, because the disk of a Mac cannot hold all these names.
  const env = { ...id, GIT_INDEX_FILE: join(root, 'outside-index') };
  await git(['read-tree', 'main'], { cwd, env });
  for (const [path, text] of Object.entries(files)) {
    const sha =
      text === null ? '' : (await git(['hash-object', '-w', '--stdin'], { cwd, input: text })).stdout.toString().trim();
    const input = text === null ? `0 ${'0'.repeat(40)}\t${path}\0` : `100644 ${sha}\t${path}\0`;
    await git(['update-index', '-z', '--index-info'], { cwd, env, input });
  }
  const tree = (await git(['write-tree'], { cwd, env })).stdout.toString().trim();
  const commit = (await git(['commit-tree', tree, '-p', 'main', '-m', 'outside'], { cwd, env })).stdout
    .toString()
    .trim();
  await git(['update-ref', 'refs/heads/main', commit], { cwd });
}

async function remoteLog(owner: string, format: string, n = 1): Promise<string> {
  return (await git(['log', `-${n}`, `--format=${format}`, 'main'], { cwd: remotes[owner]! })).stdout.toString().trim();
}

let marcel: Device;
let phone: Device;
let anna: Device;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-collab-sync-'));
  const config: Config = {
    port: 0,
    dataDir: root,
    dbFile: join(root, 'db.sqlite'),
    clonesDir: join(root, 'clones'),
    masterKey: Buffer.alloc(32, 9),
    publicHost: 'collab.example',
    adminPassword: 'admin-password-123',
    allowLocalRemotes: true,
    fetchIntervalMs: 0,
    workBackupMs: 0,
    autosaveHour: null,
    backupDir: join(root, 'backup'),
    backupIntervalMs: 0,
    maxFileBytes: 1024 * 1024,
    // This file sends many more changes than the default limit permits. A
    // retry after a 429 also counts as a request.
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

  const admin = new ApiClient('http://vault-collab.test', null, transport);
  admin.token = (await admin.login('admin', 'admin-password-123', 'setup')).token;

  for (const name of ['marcel', 'anna']) {
    const invite = await transport({
      method: 'POST',
      url: 'http://vault-collab.test/invites',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    const token = JSON.parse(new TextDecoder().decode(invite.bytes)).token as string;
    await transport({
      method: 'POST',
      url: 'http://vault-collab.test/register',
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
      url: 'http://vault-collab.test/repos',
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
  it('imports a vault with .obsidian, but never its own state', async () => {
    marcel.files.set('Projects/Trip/Packing.md', '# Packing\n- tent\n- stove\n- map\n');
    marcel.files.set('Inbox.md', 'private\n');
    marcel.files.set('.obsidian/app.json', '{"a":1}\n');
    marcel.files.set('.obsidian/plugins/vault-collab/data.json', '{"token":"secret"}');
    marcel.files.set('.obsidian/plugins/vault-collab/main.js', 'plugin code');
    marcel.files.set('.obsidian/plugins/vault-collab/state/1.json', '{}');
    const [r] = await marcel.sync();
    expect(r!.pushed).toBe(4);
    expect(await remoteFile('marcel', '.obsidian/app.json')).toBe('{"a":1}\n');
    expect(await remoteFile('marcel', '.obsidian/plugins/vault-collab/main.js')).toBe('plugin code');
    expect(await remoteFile('marcel', '.obsidian/plugins/vault-collab/data.json')).toBeNull();
    // The vault is synced but not saved. The save commits all of it as the import.
    expect(await savedFile('marcel', '.obsidian/app.json')).toBeNull();
    expect(await marcel.save()).toBe(4);
    expect(await savedFile('marcel', '.obsidian/app.json')).toBe('{"a":1}\n');
    expect(await remoteLog('marcel', '%an|%cn|%s')).toBe('marcel|Vault Collab|Initial import');
  });

  it('syncs a second device and pushes nothing', async () => {
    phone.files.set('Inbox.md', 'private\n');
    const [r] = await phone.sync();
    expect(r!.pushed).toBe(0);
    expect(r!.pulled).toBe(3);
    expect(phone.files.text('Projects/Trip/Packing.md')).toBe('# Packing\n- tent\n- stove\n- map\n');
  });

  it("mounts a shared folder for the recipient, outside the recipient's own repo", async () => {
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

  it("commits the edit of the recipient to the owner's repo, with the recipient as the author", async () => {
    anna.files.set('Trip/Route.md', 'north\n');
    await anna.sync();
    expect(await remoteFile('marcel', 'Projects/Trip/Route.md')).toBe('north\n');
    expect(await anna.save()).toBeGreaterThan(0);
    expect(await remoteLog('marcel', '%an|%cn')).toBe('anna|Vault Collab');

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

  it('keeps the two versions when edits overlap', async () => {
    await marcel.sync();
    marcel.files.set('Projects/Trip/Packing.md', '# Packing list\n- big tent\n- stove\n- map\n- compass\n');
    anna.files.set('Trip/Packing.md', '# Packing list\n- small tent\n- stove\n- map\n- compass\n');
    await marcel.sync();
    const [, share] = await anna.sync();
    const copy = `Trip/${conflictPath('Packing.md', 'anna', new Date('2026-11-21T12:00:00Z'))}`;
    expect(share!.conflicts).toEqual([copy]);
    expect(anna.files.text('Trip/Packing.md')).toContain('big tent');
    expect(anna.files.text(copy)).toContain('small tent');
    expect(await remoteFile('marcel', `Projects/${copy}`)).toContain('small tent');
  });

  it('gives an edit priority over a deletion', async () => {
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

  it('sends a rename without other changes as a rename', async () => {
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

  it('keeps a rename for the next run when the sync is not successful', async () => {
    await marcel.rename('Archive/Inbox.md', 'Archive/2026/Inbox.md');
    marcel.offlineForCommits = true;
    await expect(marcel.sync()).rejects.toThrow('offline');
    expect(marcel.renames).toEqual([['Archive/Inbox.md', 'Archive/2026/Inbox.md']]);

    marcel.offlineForCommits = false;
    const [r] = await marcel.sync();
    expect(marcel.renames).toEqual([]);
    // One rename operation. Without the rename, the sync sends a deletion and a new file.
    expect(r!.pushed).toBe(1);
    expect(await remoteFile('marcel', 'Archive/2026/Inbox.md')).toBe('private\n');
  });

  it('keeps the workspace layout of each device', async () => {
    await phone.sync();
    marcel.files.set('.obsidian/workspace.json', '{"laptop":true}');
    await marcel.sync();
    phone.files.set('.obsidian/workspace.json', '{"phone":true}');
    const [r] = await phone.sync();
    expect(r!.conflicts).toEqual([]);
    expect(phone.files.text('.obsidian/workspace.json')).toBe('{"phone":true}');
    expect(await remoteFile('marcel', '.obsidian/workspace.json')).toBe('{"phone":true}');
  });

  it('does not change files on the ignore list, in the two directions', async () => {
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

    // Deleted on the laptop and still ignored: the repo keeps the file.
    await marcel.files.remove('Notes.tmp');
    await marcel.sync();
    expect(await remoteFile('marcel', 'Notes.tmp')).toBe('from the phone\n');

    // The file is not on the list now: the laptop gets it, as all devices do.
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

  it('ignores the paths in the ignore list of the repo on all the devices, and sends none of them', async () => {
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

  it('skips files above its own limit in the two directions, and does not change them for other devices', async () => {
    const big = 'x'.repeat(4000);
    marcel.files.set('Video.bin', big);
    await marcel.sync();
    phone.maxFileBytes = 1000;
    try {
      const [first] = await phone.sync();
      expect(first!.skipped).toEqual(['Video.bin']);
      expect(phone.files.text('Video.bin')).toBeUndefined();
      // A large file of this device: it stays here, and the sync never sends it.
      phone.files.set('Clip.bin', big);
      const [second] = await phone.sync();
      expect(second!.skipped.sort()).toEqual(['Clip.bin', 'Video.bin']);
      expect(await remoteFile('marcel', 'Clip.bin')).toBeNull();
      // A plugin that is larger than the limit still comes, because the limit does not apply to the config folder.
      marcel.files.set('.obsidian/plugins/big-plugin/main.js', big);
      await marcel.sync();
      await phone.sync();
      expect(phone.files.text('.obsidian/plugins/big-plugin/main.js')).toBe(big);
      // The laptop's edit of the large file does not go to the phone, and the phone does not delete the file.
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

  it("pauses a share when the folder is not in the owner's repo, and does not change the copy", async () => {
    await marcel.sync();
    await anna.sync();
    const tripPaths = marcel.files.paths().filter((p) => p.startsWith('Projects/Trip/'));
    const saved = new Map(tripPaths.map((p) => [p, marcel.files.text(p)!]));
    const annaBefore = anna.files.paths().filter((p) => p.startsWith('Trip/'));
    expect(annaBefore.length).toBeGreaterThan(0);

    // A different Git client deletes the shared folder. In Obsidian, the plugin
    // of the owner does not send deletions that make a shared folder empty.
    const rootMount = (await marcel.api.me()).vaults
      .find((v) => v.id === marcel.vaultId)!
      .mounts.find((m) => m.kind === 'root')!.id;
    const { files } = await marcel.api.tree(rootMount);
    const deletions = files.filter((f) => f.path.startsWith('Projects/Trip/'));
    await marcel.api.changes(rootMount, {
      changes: deletions.map((f) => ({ op: 'delete' as const, path: f.path, sha: f.sha })),
    });
    await marcel.sync();
    const [, share] = await anna.sync();
    expect(share!.paused).toBe('share_broken');
    expect(anna.files.paths().filter((p) => p.startsWith('Trip/'))).toEqual(annaBefore);

    // When the folder is there again, the share continues without loss of data.
    for (const [p, text] of saved) marcel.files.set(p, text);
    await marcel.sync();
    const [, resumed] = await anna.sync();
    expect(resumed!.paused).toBeNull();
    expect(anna.files.paths().filter((p) => p.startsWith('Trip/'))).toEqual(annaBefore);
  });

  it('removes a revoked share, but keeps local edits that did not sync', async () => {
    await anna.sync();
    anna.files.set('Trip/Notes.md', 'not yet synced\n');
    const share = (await marcel.api.me()).shares_owned[0]!;
    await transport({
      method: 'DELETE',
      url: `http://vault-collab.test/shares/${share.id}`,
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
  it('merges a canvas by card, when the two sides added a card at the end', () => {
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

  it('rejects a merge that gives incorrect JSON', () => {
    const base = enc('{\n"a": 1\n}\n');
    const local = enc('{\n"a": 1,\n"b": 2\n}\n');
    const remote = enc('{\n"a": 1,\n"c": 3\n}\n');
    expect(mergeText('x.json', base, local, remote, parseYaml)).toBeNull();
  });

  const base = enc('views:\n  - type: table\n    name: All\n    limit: 10\n  - type: cards\n    name: Board\n');

  it('merges edits to different lines of a base, which is YAML', () => {
    const local = enc(
      'views:\n  - type: table\n    name: Everything\n    limit: 10\n  - type: cards\n    name: Board\n',
    );
    const remote = enc('views:\n  - type: table\n    name: All\n    limit: 10\n  - type: cards\n    name: Wall\n');
    const merged = mergeText('Tasks.base', base, local, remote, parseYaml);
    expect(new TextDecoder().decode(merged!)).toBe(
      'views:\n  - type: table\n    name: Everything\n    limit: 10\n  - type: cards\n    name: Wall\n',
    );
  });

  it('rejects a merge that gives an incorrect base', () => {
    // The two sides give the first view an order, on different lines. The result has a duplicate key.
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

  it('keeps the renames of a mount that had an error, and removes the others', () => {
    expect(renamesToKeep(pending, 3, contexts, new Set([2]))).toEqual([['Trip/a.md', 'Trip/b.md']]);
    expect(renamesToKeep(pending, 3, contexts, new Set())).toEqual([]);
  });

  it('keeps renames that occurred while the sync ran', () => {
    expect(renamesToKeep([...pending, ['x.md', 'y.md']], 3, contexts, new Set())).toEqual([['x.md', 'y.md']]);
  });
});

describe('a branch that is deleted on the host', () => {
  it("continues to sync the owner's devices with the working copy, and saves when the branch is there again", async () => {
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
  it('continues to sync between devices, because only a save uses the host', async () => {
    await marcel.sync();
    await phone.sync();
    const repoId = (await marcel.api.me()).repos[0]!.id;
    db.run("UPDATE repos SET state = 'no_push' WHERE id = ?", repoId);
    marcel.files.set('From laptop.md', 'laptop\n');
    await marcel.sync();
    expect(await remoteFile('marcel', 'From laptop.md')).toBe('laptop\n');
    await phone.sync();
    expect(phone.files.text('From laptop.md')).toBe('laptop\n');
    db.run("UPDATE repos SET state = 'ok' WHERE id = ?", repoId);
  });
});

describe('cases that are not in the walkthrough', () => {
  const commits = async () =>
    Number((await git(['rev-list', '--count', 'main'], { cwd: remotes.marcel! })).stdout.toString().trim());

  it('sends more than 50 changes in more than one request, and one save commits them together', async () => {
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

  it('merges, or keeps the two versions, when two devices of one user edit the same note', async () => {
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

  it('merges edits of two devices to different lines of a base', async () => {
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

  describe('a file that changes on the device while a sync runs', () => {
    /** The two devices have the note. Then the laptop uploads its version. */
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

    it('merges the text that the user typed during the download of a newer version', async () => {
      await remoteChange('Typed 1.md', '1\n2\n3\n', '1\n2\n3\nlaptop\n');
      typedDuringDownload('Typed 1.md', 'phone\n1\n2\n3\n');
      const [r] = await phone.sync();
      expect([r!.pulled, r!.merged, r!.conflicts]).toEqual([0, 1, []]);
      expect(phone.files.text('Typed 1.md')).toBe('phone\n1\n2\n3\nlaptop\n');
      expect(await remoteFile('marcel', 'Typed 1.md')).toBe('phone\n1\n2\n3\nlaptop\n');
    });

    it('merges the text that the user typed during the download of the version for the merge', async () => {
      await remoteChange('Typed 2.md', '1\n2\n3\n4\n5\n', '1\n2\n3\n4\n5\nlaptop\n');
      phone.files.set('Typed 2.md', 'phone\n1\n2\n3\n4\n5\n');
      typedDuringDownload('Typed 2.md', 'phone\n1\n2\nmore\n3\n4\n5\n');
      const [r] = await phone.sync();
      expect([r!.merged, r!.conflicts]).toEqual([1, []]);
      const merged = 'phone\n1\n2\nmore\n3\n4\n5\nlaptop\n';
      expect(phone.files.text('Typed 2.md')).toBe(merged);
      expect(await remoteFile('marcel', 'Typed 2.md')).toBe(merged);
    });

    it('keeps the text in a conflict copy where it overlaps', async () => {
      await remoteChange('Typed 3.md', 'one\n', 'laptop\n');
      typedDuringDownload('Typed 3.md', 'phone\n');
      const [r] = await phone.sync();
      const copy = conflictPath('Typed 3.md', 'marcel', new Date('2026-11-21T12:00:00Z'));
      expect(r!.conflicts).toEqual([copy]);
      expect(phone.files.text('Typed 3.md')).toBe('laptop\n');
      expect(phone.files.text(copy)).toBe('phone\n');
    });

    it('keeps a new note with the same name as a note in download', async () => {
      marcel.files.set('Typed 4.md', 'laptop\n');
      await marcel.sync();
      typedDuringDownload('Typed 4.md', 'phone\n');
      const [r] = await phone.sync();
      expect(r!.conflicts).toHaveLength(1);
      expect(phone.files.text(r!.conflicts[0]!)).toBe('phone\n');
    });

    it('removes a conflict copy that is out of date, because the file changed during the write of the copy', async () => {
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

    it('does not delete a file that was edited after the scan', async () => {
      // The first file is before the second one in the base. Thus its download comes before the deletion.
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

    it('stops without an error for a file that changes continuously, and syncs it the next time', async () => {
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

  it('lets the service write a live note, and records its base when the file and Git are the same', async () => {
    marcel.files.set('Live note.md', 'a\n');
    await marcel.sync();
    await phone.sync();
    // Live on the laptop: the editor saved the live text, and the service
    // committed it. Here, the phone sends that commit.
    marcel.live.add('Live note.md');
    marcel.files.set('Live note.md', 'a\nlive\n');
    phone.files.set('Live note.md', 'a\nlive, and more\n');
    await phone.sync();
    // The text of the note on the service. The sync of the laptop must not send its own text.
    const [whileLive] = await marcel.sync();
    expect(whileLive!.conflicts).toEqual([]);
    expect(whileLive!.pulled).toBe(0);
    expect(marcel.files.text('Live note.md')).toBe('a\nlive\n');
    expect(await remoteFile('marcel', 'Live note.md')).toBe('a\nlive, and more\n');

    // The note is not live now, and the file contains the text of the service.
    // There is nothing to send, and the base changes.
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

  it('sends a new note that is live and empty, because its live document never writes it', async () => {
    marcel.files.set('Empty new note.md', '');
    marcel.live.add('Empty new note.md');
    const [r] = await marcel.sync();
    expect(r!.pushed).toBeGreaterThan(0);
    expect(await remoteFile('marcel', 'Empty new note.md')).toBe('');
    await phone.sync();
    expect(phone.files.text('Empty new note.md')).toBe('');
    // When the note is on the service, the live document writes it again. The sync does not change it.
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
    // While the laptop pulls the note, the next change of the phone comes to the service.
    marcel.beforeBlob = async () => {
      phone.files.set('Embedded.md', '![[photo.jpg]]\nA caption.\n');
      await phone.sync();
    };
    const [r] = await marcel.sync();
    expect(marcel.files.text('Embedded.md')).toBe('![[photo.jpg]]\nA caption.\n');
    expect(r!.conflicts).toEqual([]);
  });

  it('does not restore a new note that the user renamed immediately after they typed in it live', async () => {
    await marcel.sync();
    // The live document of the laptop wrote the new note into the working copy.
    // Here, the phone sends that write. The laptop never synced the note.
    phone.files.set('Draft.md', 'typed live\n');
    await phone.sync();
    // The laptop renamed the note while it was live. The file has its new name
    // and is live with it. The live state with the old name ended with the same
    // text.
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

  it('deletes a note that had live text immediately before, but gives a later edit by a different user priority', async () => {
    marcel.files.set('Typed.md', 'a\n');
    marcel.files.set('Theirs.md', 'a\n');
    await marcel.sync();
    await phone.sync();
    // The laptop typed live in the two notes, and the service wrote the text
    // into the working copy. Then the laptop deleted the two notes.
    phone.files.set('Typed.md', 'a\nlive\n');
    phone.files.set('Theirs.md', 'a\nlive\n');
    await phone.sync();
    const sha = await gitBlobSha(new TextEncoder().encode('a\nlive\n'));
    marcel.liveBases.set('Typed.md', sha);
    marcel.liveBases.set('Theirs.md', sha);
    // A different user changed one of them after the live text of the laptop.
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

  it('keeps a note deleted that this device had open live, when it did not sync after the live text', async () => {
    marcel.files.set('Together.md', 'a\n');
    await marcel.sync();
    await phone.sync();
    // The two devices typed live. The live document of the laptop wrote the text
    // to its disk, and the service wrote it into the working copy. Here, the
    // phone sends that write. The laptop did not sync after the text.
    const live = 'a\nlive\n';
    marcel.files.set('Together.md', live);
    phone.files.set('Together.md', live);
    await phone.sync();
    marcel.liveBases.set('Together.md', await gitBlobSha(new TextEncoder().encode(live)));
    // The live state ended, and the other device deleted the note.
    await phone.files.remove('Together.md');
    await phone.sync();
    await marcel.sync();
    expect(marcel.files.text('Together.md')).toBeUndefined();
    expect(await remoteFile('marcel', 'Together.md')).toBeNull();
    marcel.liveBases.clear();
  });

  it('sends a note again that a different device deleted, when this device edited it after its live text', async () => {
    marcel.files.set('Later.md', 'a\n');
    await marcel.sync();
    await phone.sync();
    const live = 'a\nlive\n';
    phone.files.set('Later.md', live);
    await phone.sync();
    marcel.liveBases.set('Later.md', await gitBlobSha(new TextEncoder().encode(live)));
    marcel.files.set('Later.md', `${live}offline\n`);
    await phone.files.remove('Later.md');
    await phone.sync();
    await marcel.sync();
    expect(await remoteFile('marcel', 'Later.md')).toBe(`${live}offline\n`);
    marcel.liveBases.clear();
    await marcel.files.remove('Later.md');
    await marcel.sync();
    await phone.sync();
  });

  let roMount = 0;

  it('keeps the edit of a recipient in a read-only share as a local conflict copy, and uploads nothing', async () => {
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

  it('uses the settings of the vault on the first sync of a device, and merges or copies notes as before', async () => {
    const vaultApp = '{"showLineNumber":true}';
    const vaultPlugin = 'the vault’s build';
    marcel.files.set('.obsidian/app.json', vaultApp);
    marcel.files.set('.obsidian/community-plugins.json', '["vault-collab"]\n');
    marcel.files.set('.obsidian/plugins/vault-collab/main.js', vaultPlugin);
    marcel.files.set('Journal.md', 'laptop\n');
    await marcel.sync();

    // A phone with Obsidian, BRAT and the plugin, as it is before its first sync.
    const tablet = new Device('marcel');
    await tablet.login('marcel-password');
    tablet.vaultId = marcel.vaultId;
    tablet.files.set('.obsidian/app.json', '{}');
    tablet.files.set('.obsidian/community-plugins.json', '["obsidian42-brat","vault-collab"]\n');
    tablet.files.set('.obsidian/plugins/vault-collab/main.js', 'a newer build');
    tablet.files.set('.obsidian/plugins/obsidian42-brat/main.js', 'brat');
    tablet.files.set('Journal.md', 'tablet\n');

    const [r] = await tablet.sync();
    expect(r!.replaced.sort()).toEqual(
      ['.obsidian/app.json', '.obsidian/community-plugins.json', '.obsidian/plugins/vault-collab/main.js'].sort(),
    );
    expect(tablet.files.text('.obsidian/app.json')).toBe(vaultApp);
    expect(tablet.files.text('.obsidian/community-plugins.json')).toBe('["vault-collab"]\n');
    expect(tablet.files.text('.obsidian/plugins/vault-collab/main.js')).toBe(vaultPlugin);
    // Files that only the device has are uploaded. A note is still work of the user, thus the two versions stay.
    expect(await remoteFile('marcel', '.obsidian/plugins/obsidian42-brat/main.js')).toBe('brat');
    const copy = conflictPath('Journal.md', 'marcel', new Date('2026-11-21T12:00:00Z'));
    expect(r!.conflicts).toEqual([copy]);
    expect(tablet.files.paths().filter((p) => p.startsWith('.obsidian/') && p.includes('(conflict'))).toEqual([]);
    expect(await remoteFile('marcel', '.obsidian/community-plugins.json')).toBe('["vault-collab"]\n');

    // This applies only to the first sync. After it, the settings of the device
    // change those of the vault, as all files do.
    tablet.files.set('.obsidian/app.json', '{"vimMode":true}');
    const [later] = await tablet.sync();
    expect(later!.replaced).toEqual([]);
    expect(await remoteFile('marcel', '.obsidian/app.json')).toBe('{"vimMode":true}');
  });

  it('removes a revoked share without local changes, and keeps no copy', async () => {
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

  it('ignores names when only the letter case is different, and syncs the other files', async () => {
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

  it('merges the next edits after a rename together with an edit', async () => {
    marcel.files.set('Draft.md', 'one\ntwo\nthree\n');
    await marcel.sync();
    await phone.sync();
    await marcel.rename('Draft.md', 'Final.md');
    marcel.files.set('Final.md', 'one\ntwo\nthree\nfour\n');
    await marcel.sync();
    await phone.sync();
    marcel.files.set('Final.md', 'ONE\ntwo\nthree\nfour\n');
    phone.files.set('Final.md', 'one\ntwo\nthree\nFOUR\n');
    await phone.sync();
    const [r] = await marcel.sync();
    expect(r).toMatchObject({ merged: 1, conflicts: [] });
    expect(marcel.files.text('Final.md')).toBe('ONE\ntwo\nthree\nFOUR\n');
    await phone.sync();
  });
});

describe('two names in the repo that are different only in letter case', () => {
  it('do not stop the other files, and a device with only one of them does not delete the other', async () => {
    await pushFromOutside('marcel', {
      'Case/README.md': 'loud\n',
      'Case/Readme.md': 'quiet\n',
      'Case/Other.md': 'other\n',
    });
    const [r] = await phone.sync();
    expect(r!.caseCollisions.sort()).toEqual(['Case/README.md', 'Case/Readme.md']);
    expect(phone.files.text('Case/Other.md')).toBe('other\n');
    // On a Mac, the clone of a different client can put one of them into the vault.
    phone.files.set('Case/README.md', 'loud\n');
    phone.files.set('Case/Other.md', 'other, edited\n');
    await phone.sync();
    expect(await remoteFile('marcel', 'Case/Other.md')).toBe('other, edited\n');
    await phone.files.remove('Case/README.md');
    await phone.sync();
    expect(await remoteFile('marcel', 'Case/README.md')).toBe('loud\n');
    expect(await remoteFile('marcel', 'Case/Readme.md')).toBe('quiet\n');

    await marcel.save();
    await pushFromOutside('marcel', { 'Case/Readme.md': null });
    const [clean] = await phone.sync();
    expect(clean!.caseCollisions).toEqual([]);
    expect(phone.files.text('Case/README.md')).toBe('loud\n');
  });
});

describe('a name in decomposed Unicode (NFD) that a different Git client pushed', () => {
  it('syncs as all other names: pull, edit, rename and delete', async () => {
    const folder = 'Ho\u0308hen';
    await pushFromOutside('marcel', { [`${folder}/U\u0308bung.md`]: 'one\n', [`${folder}/Mu\u0308ll.md`]: 'x\n' });
    await phone.sync();
    expect(phone.files.paths().filter((p) => p.startsWith('H'))).toEqual([
      'H\u00f6hen/M\u00fcll.md',
      'H\u00f6hen/\u00dcbung.md',
    ]);
    expect((await phone.sync())[0]).toMatchObject({ pushed: 0, pulled: 0, caseCollisions: [] });

    phone.files.set('H\u00f6hen/\u00dcbung.md', 'two\n');
    await phone.files.remove('H\u00f6hen/M\u00fcll.md');
    expect((await phone.sync())[0]).toMatchObject({ pushed: 2 });
    expect(await remoteFile('marcel', `${folder}/U\u0308bung.md`)).toBe('two\n');
    expect(await remoteFile('marcel', `${folder}/Mu\u0308ll.md`)).toBeNull();

    await phone.rename('H\u00f6hen/\u00dcbung.md', 'H\u00f6hen/T\u00fcr.md');
    await phone.sync();
    await marcel.sync();
    expect(marcel.files.text('H\u00f6hen/T\u00fcr.md')).toBe('two\n');
    expect(marcel.files.paths().filter((p) => p.startsWith('H'))).toEqual(['H\u00f6hen/T\u00fcr.md']);
  });
});

describe('a file that the device cannot read or write', () => {
  /** Fails for these paths, as the file system does. */
  const broken = (device: Device, name: 'read' | 'write', ...paths: string[]) => {
    const real = device.files[name].bind(device.files) as (path: string, data: Uint8Array) => Promise<never>;
    device.files[name] = (async (path: string, data: Uint8Array) => {
      if (paths.includes(path)) throw new Error('EPERM');
      return real(path, data);
    }) as never;
    return () => {
      device.files[name] = real as never;
    };
  };

  it('does not stop the other files in the two directions, and is not a deletion', async () => {
    marcel.files.set('Err/locked.md', 'one\n');
    marcel.files.set('Err/fine.md', 'one\n');
    await marcel.sync();
    await phone.sync();

    // The new version makes a read necessary.
    phone.files.set('Err/locked.md', 'two\n');
    phone.files.set('Err/fine.md', 'two\n');
    phone.files.set('Err/new.md', 'new\n');
    marcel.files.set('Err/from laptop.md', 'laptop\n');
    await marcel.sync();
    const repair = broken(phone, 'read', 'Err/locked.md');
    const [r] = await phone.sync();
    expect(r!.failed).toEqual(['Err/locked.md']);
    expect(await remoteFile('marcel', 'Err/fine.md')).toBe('two\n');
    expect(await remoteFile('marcel', 'Err/new.md')).toBe('new\n');
    expect(await remoteFile('marcel', 'Err/locked.md')).toBe('one\n');
    expect(phone.files.text('Err/from laptop.md')).toBe('laptop\n');

    repair();
    expect((await phone.sync())[0]!.failed).toEqual([]);
    expect(await remoteFile('marcel', 'Err/locked.md')).toBe('two\n');
  });

  it('is pulled again at each sync when the system does not accept its name', async () => {
    await marcel.sync();
    marcel.files.set('Err/What is this?.md', 'a question\n');
    marcel.files.set('Err/zzz.md', 'after it\n');
    await marcel.sync();
    const repair = broken(phone, 'write', 'Err/What is this?.md');
    for (let i = 0; i < 2; i++) {
      const [r] = await phone.sync();
      expect(r!.failed).toEqual(['Err/What is this?.md']);
    }
    expect(phone.files.text('Err/zzz.md')).toBe('after it\n');
    expect(await remoteFile('marcel', 'Err/What is this?.md')).toBe('a question\n');
    repair();
    await phone.sync();
    expect(phone.files.text('Err/What is this?.md')).toBe('a question\n');
  });

  it('keeps its old version on the service when the user renamed it', async () => {
    marcel.files.set('Err/before.md', 'text\n');
    await marcel.sync();
    await marcel.rename('Err/before.md', 'Err/after.md');
    marcel.files.set('Err/after.md', 'text, edited\n');
    const repair = broken(marcel, 'read', 'Err/after.md');
    const [r] = await marcel.sync();
    expect(r!.failed).toEqual(['Err/after.md']);
    expect(await remoteFile('marcel', 'Err/before.md')).toBe('text\n');
    repair();
    // In the plugin, the rename stays for the next sync (syncing.ts).
    await marcel.sync();
    expect(await remoteFile('marcel', 'Err/after.md')).toBe('text, edited\n');
    expect(await remoteFile('marcel', 'Err/before.md')).toBeNull();
  });

  it('stays when its conflict copy cannot be written', async () => {
    marcel.files.set('Err/both.md', 'start\n');
    await marcel.sync();
    await phone.sync();
    marcel.files.set('Err/both.md', 'laptop\n');
    await marcel.sync();
    phone.files.set('Err/both.md', 'phone\n');
    const copy = conflictPath('Err/both.md', 'marcel', new Date('2026-11-21T12:00:00Z'));
    const repair = broken(phone, 'write', copy);
    expect((await phone.sync())[0]).toMatchObject({ failed: ['Err/both.md'], conflicts: [] });
    expect(phone.files.text('Err/both.md')).toBe('phone\n');
    repair();
    expect((await phone.sync())[0]!.conflicts).toEqual([copy]);
    expect(phone.files.text(copy)).toBe('phone\n');
  });
});

describe('a share that ends, with files that never synced', () => {
  const shared = async (name: string) => {
    marcel.files.set(`Ends/${name}/a.md`, 'a\n');
    await marcel.sync();
    const { id } = await marcel.api.createShare(repoIds.marcel!, `Ends/${name}`, 'anna', 'rw');
    await anna.api.mountShare(id, anna.vaultId, name);
    await anna.sync();
    expect(anna.files.text(`${name}/a.md`)).toBe('a\n');
    return id;
  };

  it('keeps a file above the size limit', async () => {
    const id = await shared('Big');
    anna.maxFileBytes = 1000;
    await anna.files.write('Big/film.mp4', random(2000));
    await anna.sync();
    await marcel.api.deleteShare(id);
    await anna.sync();
    anna.maxFileBytes = null;
    expect(anna.files.paths().filter((p) => p.startsWith('Big'))).toEqual([
      'Big (unshared)/a.md',
      'Big (unshared)/film.mp4',
    ]);
  });

  it('keeps an ignored file, but not a metadata file of Finder', async () => {
    const first = await shared('Ignored');
    const second = await shared('Finder');
    anna.ignore = '*.tmp';
    anna.files.set('Ignored/draft.tmp', 'mine\n');
    anna.files.set('Finder/.DS_Store', 'icons');
    await anna.sync();
    await marcel.api.deleteShare(first);
    await marcel.api.deleteShare(second);
    await anna.sync();
    anna.ignore = '';
    expect(anna.files.text('Ignored (unshared)/draft.tmp')).toBe('mine\n');
    expect(anna.files.paths().filter((p) => p.startsWith('Finder'))).toEqual([]);
  });
});

describe('downloads', () => {
  it('gets small files in groups of up to 100 files', async () => {
    await phone.sync();
    for (let i = 0; i < 120; i++) marcel.files.set(`Group/n${i}.md`, `note ${i}\n`);
    await marcel.sync();
    const [blobs, groups] = [phone.blobRequests, phone.groupRequests];
    const [r] = await phone.sync();
    expect(r!.pulled).toBe(120);
    expect(phone.groupRequests - groups).toBe(2);
    expect(phone.blobRequests - blobs).toBe(0);
    expect(phone.files.text('Group/n119.md')).toBe('note 119\n');
    for (let i = 0; i < 120; i++) await marcel.files.remove(`Group/n${i}.md`);
    marcel.maxDeletions = 1000;
    await marcel.sync();
    marcel.maxDeletions = undefined;
    await phone.sync();
  });
});

describe('deletions', () => {
  const notes = (folder: string, n: number) => Array.from({ length: n }, (_, i) => `${folder}/n${i}.md`);
  const add = async (d: Device, paths: string[]) => {
    for (const p of paths) d.files.set(p, `${p}\n`);
    await d.sync();
  };
  const removeAll = async (d: Device, paths: string[]) => {
    for (const p of paths) await d.files.remove(p);
  };

  it('holds the deletions above the limit, syncs the other files, and sends them when the user approves', async () => {
    const paths = notes('Held', 5);
    await add(marcel, paths);
    marcel.files.set('Copy of n0.md', `${paths[0]}\n`);
    await marcel.sync();
    await phone.sync();
    marcel.maxDeletions = 3;
    try {
      await removeAll(marcel, paths);
      marcel.files.set('Held/new.md', 'new\n');
      const [r] = await marcel.sync();
      expect(r!.heldDeletions.sort()).toEqual(paths);
      expect(await remoteFile('marcel', 'Held/new.md')).toBe('new\n');
      expect(await remoteFile('marcel', paths[0]!)).toBe(`${paths[0]}\n`);
      // Each sync holds them again until the user answers.
      expect((await marcel.sync())[0]!.heldDeletions).toHaveLength(5);
      for (const p of paths) marcel.approved.add(p);
      const [sent] = await marcel.sync();
      expect(sent!.heldDeletions).toEqual([]);
      expect(await remoteFile('marcel', paths[0]!)).toBeNull();
    } finally {
      marcel.maxDeletions = undefined;
      marcel.approved.clear();
    }
    // The other device keeps the deleted files in the trash, also when a different file has the same content.
    await phone.sync();
    expect(phone.files.trashed).toEqual(expect.arrayContaining(paths));
    expect(phone.files.text(paths[0]!)).toBeUndefined();
  });

  it('pulls the held files again when the user restores them', async () => {
    const paths = notes('Restored', 4);
    await add(marcel, paths);
    marcel.maxDeletions = 3;
    try {
      await removeAll(marcel, paths);
      expect((await marcel.sync())[0]!.heldDeletions).toHaveLength(4);
      for (const p of paths) marcel.restore.add(p);
      const [r] = await marcel.sync();
      expect(r!.pulled).toBe(4);
      expect(marcel.files.text(paths[3]!)).toBe(`${paths[3]}\n`);
    } finally {
      marcel.maxDeletions = undefined;
      marcel.restore.clear();
    }
    expect((await marcel.sync())[0]!.heldDeletions).toEqual([]);
  });

  it('counts only deletions: a move without a rename event is not a deletion', async () => {
    const paths = notes('Moved', 3);
    await add(marcel, paths);
    await phone.sync();
    marcel.maxDeletions = 0;
    try {
      for (const p of paths) await marcel.files.rename(p, p.replace('Moved/', 'Elsewhere/'));
      const [r] = await marcel.sync();
      expect(r!.heldDeletions).toEqual([]);
      expect(await remoteFile('marcel', 'Elsewhere/n0.md')).toBe('Moved/n0.md\n');
    } finally {
      marcel.maxDeletions = undefined;
    }
    // The file comes again at its new path. Thus the old file does not go to the trash.
    const trashed = phone.files.trashed.length;
    await phone.sync();
    expect(phone.files.trashed.length).toBe(trashed);
    expect(phone.files.text('Elsewhere/n0.md')).toBe('Moved/n0.md\n');
  });

  it('sends no deletion that makes a share empty, also in more than one request', async () => {
    const paths = notes('Projects/Emptied', 60);
    await add(marcel, paths);
    const repoId = (await marcel.api.me()).repos[0]!.id;
    const share = await marcel.api.createShare(repoId, 'Projects/Emptied', 'anna', 'rw');
    const mount = (await anna.api.mountShare(share.id, anna.vaultId, 'Emptied')).id;
    await anna.sync();
    const local = paths.map((p) => p.replace('Projects/', ''));
    await removeAll(anna, local);
    const results = await anna.sync();
    const r = results.find((x) => x.emptiedShares.length > 0)!;
    expect(r.emptiedShares).toEqual([{ folder: 'Emptied', paths: expect.arrayContaining(local) }]);
    expect(r.emptiedShares[0]!.paths).toHaveLength(60);
    expect(r.heldDeletions).toEqual([]);
    for (const p of paths) expect(await remoteFile('marcel', p)).not.toBeNull();

    // The owner: a deletion of all the files in the shared folder of the root mount.
    await removeAll(marcel, paths);
    const [own] = await marcel.sync();
    expect(own!.emptiedShares).toEqual([{ folder: 'Projects/Emptied', paths: expect.arrayContaining(paths) }]);
    expect(await remoteFile('marcel', paths[0]!)).not.toBeNull();

    for (const p of local) anna.restore.add(`${p}`);
    for (const p of paths) marcel.restore.add(p);
    try {
      await anna.sync();
      await marcel.sync();
    } finally {
      anna.restore.clear();
      marcel.restore.clear();
    }
    expect(anna.files.text(local[0]!)).toBe(`${paths[0]}\n`);
    expect(marcel.files.text(paths[0]!)).toBe(`${paths[0]}\n`);
    await marcel.api.deleteShare(share.id);
    await anna.sync();
    expect(mount).toBeGreaterThan(0);
  });
});

describe('recordRename', () => {
  it('joins a sequence of renames, and removes one that returns to its first name', () => {
    let p = recordRename([], 'a.md', 'b.md');
    p = recordRename(p, 'x.md', 'y.md');
    p = recordRename(p, 'b.md', 'c.md');
    expect(p).toEqual([
      ['x.md', 'y.md'],
      ['a.md', 'c.md'],
    ]);
    expect(recordRename(p, 'y.md', 'x.md')).toEqual([['a.md', 'c.md']]);
  });

  it('keeps no entry for a folder rename that was reverted', () => {
    let p: [string, string][] = [];
    for (const f of ['Packing.md', 'Route.md']) p = recordRename(p, `Trip/${f}`, `Journey/${f}`);
    for (const f of ['Packing.md', 'Route.md']) p = recordRename(p, `Journey/${f}`, `Trip/${f}`);
    expect(p).toEqual([]);
  });
});

describe('large files that are uploaded as raw bytes', () => {
  const binary = (size: number, seed: number) => {
    const data = new Uint8Array(size);
    for (let i = 0; i < size; i++) data[i] = (i * seed) % 256;
    return data;
  };
  const remoteBytes = async (path: string) => {
    const clone = join(root, 'clones', `${repoIds.marcel}.git`);
    return new Uint8Array((await git(['show', `refs/vault-collab/work:${path}`], { cwd: clone })).stdout);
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

  it('uploads a file above the inline limit, after a small file that goes inline', async () => {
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
    // There is nothing more to upload, because the file is in the base.
    await marcel.sync();
    expect(marcel.uploads - uploads).toBe(1);
  });

  it('sends uploaded files together, because only inline content counts in the size of a request', async () => {
    marcel.maxCommitBytes = 100_000;
    try {
      for (let i = 0; i < 4; i++) marcel.files.write(`Large/batch-${i}.jpg`, binary(50_000, 19 + i));
      const [uploads, requests] = [marcel.uploads, marcel.changeRequests];
      await marcel.sync();
      expect(marcel.uploads - uploads).toBe(4);
      expect(marcel.changeRequests - requests).toBe(1);
      expect((await remoteBytes('Large/batch-3.jpg')).byteLength).toBe(50_000);
    } finally {
      marcel.maxCommitBytes = null;
    }
  });

  it('uploads the new content of a renamed file, and a conflict copy of a large file', async () => {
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

  it('does not send a file that changed after the scan, and the next sync sends its new version', async () => {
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

  it('uploads again when the service does not have an upload any more, for example after its restart', async () => {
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

describe('large files that are sent in pieces', () => {
  const inWork = async (owner: string, path: string) => {
    const clone = join(root, 'clones', `${repoIds[owner]}.git`);
    return (await git(['show', `refs/vault-collab/work:${path}`], { cwd: clone })).stdout;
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

  it('sends a maximum of one piece in each request, and gives the progress', async () => {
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

  it('continues at the next sync where it stopped, when the notes are already there', async () => {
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
    // The first request asks for the position. There were three more pieces.
    expect(marcel.pieces).toHaveLength(4);
    expect(Buffer.from(film).equals(await inWork('marcel', 'Pieces/long.mp4'))).toBe(true);
  });

  it('starts again when the service lost its part, for example after a restart', async () => {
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

  it('replaces the only file of a shared folder with a large file that has a different name', async () => {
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

describe('large files that are downloaded in pieces', () => {
  const PIECE = 10_000;
  const INCOMING = '.obsidian/plugins/vault-collab/state/incoming/';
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

  it('downloads a new file and a new version of it in pieces, and keeps no temporary files', async () => {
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
    // The two sides are the same. No data goes in the two directions.
    expect((await phone.sync())[0]).toMatchObject({ pulled: 0, pushed: 0 });
  });

  it('continues at the next sync where it stopped', async () => {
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

  it('downloads a file again if its data on the disk was incorrect, and never moves a damaged file into the vault', async () => {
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
    expect((await phone.sync())[0]!.failed).toEqual(['Down/hopeless.mp4']);
    expect(phone.files.files.has('Down/hopeless.mp4')).toBe(false);
    phone.files.append = append;
    await phone.sync();
    expect(phone.files.files.has('Down/hopeless.mp4')).toBe(true);
  });

  it('keeps the two versions when two devices replaced the same large file', async () => {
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

  it('does not change a file that the user edited during the download of its new version', async () => {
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

  it('restores the old file when the new file cannot replace it', async () => {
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
    expect((await phone.sync())[0]!.failed).toEqual(['Down/refused.mp4']);
    expect(same(phone.files.files.get('Down/refused.mp4')?.data, before)).toBe(true);
    phone.files.rename = rename;
    await phone.sync();
    expect((await marcel.sync())[0]).toMatchObject({ deletedLocally: 0, conflicts: [] });
  });
});

describe('the maximum file size of the service', () => {
  it('skips a larger file and syncs the other files', async () => {
    marcel.files.set('Media/big.bin', 'x'.repeat(1024 * 1024 + 1));
    marcel.files.set('Media/small.bin', 'y'.repeat(1024 * 1024));
    const [r] = await marcel.sync();
    expect(r!.skipped).toEqual(['Media/big.bin']);
    expect(await remoteFile('marcel', 'Media/small.bin')).toHaveLength(1024 * 1024);
    expect(await remoteFile('marcel', 'Media/big.bin')).toBeNull();
  });
});

describe('a vault that moves to a different repo', () => {
  it('uploads its files to the new repo, and does not delete them on the device', async () => {
    // The new root mount must not get the id of the old one. With that id, it
    // also gets the sync state of the device for the old repo. In that state,
    // all the files have a base.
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
  it('never writes a path that is not valid, and tells the user the path', async () => {
    // A service that still sends the contents of an incorrect tree from an owner.
    const text = new TextEncoder();
    const blobs = new Map<string, Uint8Array>();
    const file = async (path: string, content: string) => {
      const data = text.encode(content);
      const sha = await gitBlobSha(data);
      blobs.set(sha, data);
      return { path, sha, size: data.byteLength, mtime: 1 };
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
      blobs: async (_mount, shas) => new Map(shas.map((sha) => [sha, blobs.get(sha)!] as const)),
      blobPart: async (_mount, sha, offset, length) => blobs.get(sha)!.slice(offset, offset + length),
      upload: async () => {
        throw new Error('nothing to send');
      },
      changes: async () => {
        throw new Error('nothing to send');
      },
      ignored: async () => [],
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
      pluginDir: '.obsidian/plugins/vault-collab',
      username: 'anna',
      renames: [],
    });
    const r = await engine.syncMount(ctx!);
    expect(local.paths()).toEqual(['Trip/Note.md']);
    expect(r.pulled).toBe(1);
    expect(r.refusedPaths.sort()).toEqual(['Trip/../Escape.md', 'Trip/.git/config', 'Trip/back\\slash.md']);
  });
});
