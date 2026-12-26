import './dom.ts';
import { join } from 'node:path';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { type MountInfo, type RepoInfo, textEdits, type VaultInfo } from '@vault-collab/shared';
import { type App, editorInfoField } from 'obsidian';
import { expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { git } from '../../service/src/git/exec.ts';
import { b64, passwordOf, type Service, startService, until } from '../../service/test/service.ts';
import { ApiClient, type Transport } from '../src/api.ts';
import type { AdapterState } from '../src/obsidian/adapters.ts';
import { Core } from '../src/obsidian/core.ts';
import { LiveNotes } from '../src/obsidian/live.ts';
import { Syncing, type SyncingParts } from '../src/obsidian/syncing.ts';
import { Services } from '../src/services.ts';
import { defaultSettings } from '../src/settings.ts';
import { recordRename } from '../src/sync/contexts.ts';
import { SyncEngine } from '../src/sync/engine.ts';
import { MemoryFiles, MemoryState } from './memory.ts';
import { testStatus } from './parts.ts';

// Random operations on three devices and a different Git client
// (docs/design/development.md, Tests). The parts of the plugin and the service
// are the real ones. Only Obsidian and the disk are replaced.
//
// Each line that a user writes is a word that occurs only one time. After each
// round, all the devices must have the same files. Each word that no user deleted
// must be in a file, and never two times in one file.
//
//   RANDOM_SEED=7 RANDOM_ROUNDS=200 npx vitest run --project default packages/plugin/test/random-sync.test.ts

const SEEDS = process.env.RANDOM_SEED ? [Number(process.env.RANDOM_SEED)] : [1, 2, 3];
const ROUNDS = Number(process.env.RANDOM_ROUNDS ?? 2);
const STEPS = 25;
/** This file is always there, because a shared folder must not become empty. */
const ANCHOR = 'Shared/anchor.md';
/** The note with the most operations. */
const BUSY = 'Shared/n0.md';

/** The same seed gives the same operations. But the time of an answer is different in each run. */
function randomNumbers(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >>> 8) % below;
  };
}

/** The disk of a device. Obsidian shows a change of an open file in its editor. */
class Disk extends MemoryFiles {
  changed: (path: string) => void = () => {};

  override async write(path: string, data: Uint8Array, mtime?: number) {
    const file = await super.write(path, data, mtime);
    this.changed(path);
    return file;
  }

  override async remove(path: string) {
    await super.remove(path);
    this.changed(path);
  }

  override async trash(path: string) {
    await super.trash(path);
    this.changed(path);
  }
}

class Device {
  readonly name: string;
  readonly disk = new Disk();
  private readonly core: Core;
  private readonly syncing: Syncing;
  private readonly live: LiveNotes;
  private readonly api: ApiClient;
  /** The open note. */
  editor: { view: EditorView; info: { file: { path: string } } } | null = null;
  private fromDisk = false;
  online = true;
  /** The connection stops after this number of requests. */
  requestsLeft = Number.POSITIVE_INFINITY;

  constructor(name: string, username: string, s: Service, vaultId: number) {
    this.name = name;
    const transport: Transport = async (req) => {
      if (!this.online || this.requestsLeft-- <= 0) throw new Error('offline');
      const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body ?? null });
      return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
    };
    const noWait = async () => {};
    this.api = new ApiClient(s.url, null, transport, noWait);
    const settings = { ...defaultSettings(false), service: 'key', username, vaultId, serviceUrl: s.url };
    const services = new Services({
      home: this.api,
      transport,
      deviceName: () => name,
      sessions: () => ({}),
      save: noWait,
    });
    this.core = new Core({
      app: {
        vault: { configDir: '.obsidian' },
        workspace: { getActiveFile: () => null, iterateAllLeaves: () => {} },
      } as unknown as App,
      settings,
      store: noWait,
      api: this.api,
      services,
      pluginDir: '.obsidian/plugins/vault-collab',
    });
    const state = new MemoryState() as unknown as AdapterState;
    this.live = new LiveNotes(this.core, state, { setText: () => {} } as unknown as HTMLElement, () => {
      void this.sync();
    });
    this.syncing = new Syncing(this.core, {
      engine: new SyncEngine(this.disk, services, state, parseYaml),
      state,
      status: testStatus().status,
      isLive: (path: string) => this.live.find(path) !== null,
      written: () => this.live.written(),
      remoteMoved: () => {},
      deletions: { take: () => ({ approved: new Set(), restore: new Set() }), synced: noWait },
    } as unknown as SyncingParts);
    this.disk.changed = (path) => this.show(path);
  }

  async logIn(): Promise<void> {
    const { username } = this.core.settings;
    this.core.settings.token = this.api.token = (await this.api.login(username, passwordOf(username), this.name)).token;
  }

  sync(): Promise<string[] | null> {
    return this.syncing.sync(true);
  }

  isLive(path: string): boolean {
    return this.live.find(path) !== null;
  }

  notes(): string[] {
    return this.disk.paths().filter((p) => p !== ANCHOR);
  }

  open(path: string): void {
    this.close();
    const info = { file: { path } };
    const view = new EditorView({
      state: EditorState.create({
        doc: this.disk.text(path)!,
        extensions: [
          editorInfoField.init(() => info as never),
          this.live.editorExtension(),
          EditorView.updateListener.of((u) => {
            // Obsidian writes the file also after an edit of a different user.
            if (u.docChanged && !this.fromDisk) this.disk.set(info.file.path, u.state.doc.toString());
          }),
        ],
      }),
      parent: document.body,
    });
    this.editor = { view, info };
  }

  close(): void {
    this.editor?.view.destroy();
    this.editor = null;
  }

  private show(path: string): void {
    if (this.editor?.info.file.path !== path) return;
    const text = this.disk.text(path);
    if (text === undefined) {
      this.close();
      return;
    }
    this.fromDisk = true;
    this.edit(text);
    this.fromDisk = false;
  }

  private edit(text: string): void {
    const { view } = this.editor!;
    const changes = textEdits(view.state.doc.toString(), text).map((e) => ({
      from: e.index,
      to: e.index + e.remove,
      insert: e.insert,
    }));
    view.dispatch({ changes });
  }

  /** In the editor if the note is open. */
  write(path: string, text: string): void {
    if (this.editor?.info.file.path === path) this.edit(text);
    else this.disk.set(path, text);
  }

  async rename(from: string, to: string): Promise<void> {
    await this.disk.rename(from, to);
    this.core.settings.pendingRenames = recordRename(this.core.settings.pendingRenames, from, to);
    if (this.editor?.info.file.path === from) this.editor.info.file.path = to;
    this.live.renamed(to, from);
  }

  /** The app or the network comes back. */
  wake(): void {
    this.live.wake(true);
  }

  stop(): void {
    this.close();
    this.live.close();
  }
}

const wordsIn = (text: string) => text.match(/w\d+/g) ?? [];

async function run(seed: number): Promise<void> {
  const random = randomNumbers(seed);
  const pick = <T>(list: readonly T[]): T => list[random(list.length)]!;
  const s = await startService({
    people: ['alice', 'bob'],
    config: { rateLimits: { loginsPerMinute: 1000, commitsPerMinute: 1e6, readsPerMinute: 1e6 } },
    serve: { live: { debounceMs: 300, maxDebounceMs: 1000, retryMs: 100, pollMs: 1000 } },
  });
  const { remote, repo, vault, mount } = await s.vaultWithRepo('alice', 'Notes');
  await s.ok('alice', 'POST', `/mounts/${mount}/changes`, {
    changes: [
      { op: 'create', path: ANCHOR, content: b64('anchor\n') },
      ...[0, 1, 2].map((i) => ({ op: 'create', path: `n${i}.md`, content: b64('one\ntwo\nthree\n') })),
      ...[0, 1].map((i) => ({ op: 'create', path: `Shared/n${i}.md`, content: b64('one\ntwo\nthree\n') })),
    ],
  });
  await s.save('alice', mount);
  const share = await s.ok<{ id: number }>('alice', 'POST', '/shares', {
    repo_id: (repo as RepoInfo).id,
    path: 'Shared',
    recipient: 'bob',
    mode: 'rw',
  });
  const bobs = await s.ok<VaultInfo>('bob', 'POST', '/vaults', { name: 'Notes' });
  const shared = await s.ok<MountInfo>('bob', 'POST', `/shares/${share.id}/mounts`, {
    vault_id: bobs.id,
    name: 'Shared',
  });
  const devices = [
    new Device('laptop', 'alice', s, vault.id),
    new Device('phone', 'alice', s, vault.id),
    new Device('bob', 'bob', s, bobs.id),
  ];
  const [laptop, phone, bob] = devices as [Device, Device, Device];
  for (const d of devices) {
    await d.logIn();
    await d.sync();
  }

  let words = 0;
  const log: string[] = [];
  const written = new Set<string>();
  const deleted = new Set<string>();
  const word = () => {
    const w = `w${++words}`;
    written.add(w);
    return w;
  };
  const forget = (text: string) => {
    for (const w of wordsIn(text)) deleted.add(w);
  };
  const freeName = (d: Device) => {
    const path = `${d === bob || random(2) ? 'Shared/' : ''}n${random(8)}.md`;
    return d.disk.files.has(path) ? null : path;
  };
  /** Adds a line, changes a line, or deletes one. Many edits are at the start. Thus they are on the same lines. */
  const edited = (text: string) => {
    const lines = text.split('\n');
    const at = random(random(3) ? Math.min(2, lines.length) : lines.length);
    const kind = random(4);
    if (kind < 2) lines.splice(at, 0, word());
    else {
      forget(lines[at]!);
      if (kind === 2) lines[at] = word();
      else lines.splice(at, 1);
    }
    return lines.join('\n');
  };

  /** A commit from a different Git client. */
  const push = async () => {
    const show = async (path: string) => (await git(['show', `main:${path}`], { cwd: remote })).stdout.toString();
    const list = (await git(['ls-tree', '-r', '--name-only', 'main'], { cwd: remote })).stdout.toString().trim();
    const names = list.split('\n').filter((p) => p !== ANCHOR && !p.includes('(conflict'));
    const path = random(2) && names.includes(BUSY) ? BUSY : pick(names);
    if (!path) return 'nothing';
    const before = await show(path);
    const remove = random(4) === 0;
    if (remove) forget(before);
    const text = remove ? null : edited(before);
    const env = {
      GIT_INDEX_FILE: join(s.root, 'outside-index'),
      GIT_AUTHOR_NAME: 'O',
      GIT_AUTHOR_EMAIL: 'o@x',
      GIT_COMMITTER_NAME: 'O',
      GIT_COMMITTER_EMAIL: 'o@x',
    };
    const out = async (args: string[], input?: string) =>
      (await git(args, { cwd: remote, env, input })).stdout.toString().trim();
    await out(['read-tree', 'main']);
    const sha = text === null ? '0'.repeat(40) : await out(['hash-object', '-w', '--stdin'], text);
    await out(['update-index', '-z', '--index-info'], `${text === null ? '0' : '100644'} ${sha}\t${path}\0`);
    const commit = await out(['commit-tree', await out(['write-tree']), '-p', 'main', '-m', 'outside']);
    await out(['update-ref', 'refs/heads/main', commit]);
    return `${remove ? 'delete' : 'edit'} ${path}`;
  };

  const step = async (): Promise<string> => {
    const d = pick(devices);
    // Most operations are on one note. Thus they frequently have conflicts.
    const path = random(3) && d.disk.files.has(BUSY) ? BUSY : pick(d.notes());
    const kind = random(24);
    if (kind === 0 || !path) {
      const to = freeName(d);
      if (!to) return '';
      d.disk.set(to, `${word()}\n`);
      return `${d.name} new ${to}`;
    }
    if (kind < 6) {
      const note = d.editor && random(3) ? d.editor.info.file.path : path;
      d.write(note, edited(d.disk.text(note)!));
      return `${d.name} edit ${note} (w${words})`;
    }
    if (kind === 6) {
      const to = freeName(d);
      if (!to || path === BUSY || path.includes('(conflict')) return '';
      await d.rename(path, to);
      return `${d.name} rename ${path} ${to}`;
    }
    if (kind === 7) {
      if (path === BUSY && random(3)) return '';
      forget(d.disk.text(path)!);
      if (d.editor?.info.file.path === path) d.close();
      d.disk.files.delete(path);
      return `${d.name} delete ${path}`;
    }
    if (kind < 11) {
      d.open(path);
      return `${d.name} open ${path}`;
    }
    if (kind === 11) {
      d.close();
      return `${d.name} close`;
    }
    if (kind === 12) {
      d.online = !d.online;
      // The sockets of the device stop with its network.
      d.wake();
      return `${d.name} ${d.online ? 'online' : 'offline'}`;
    }
    if (kind === 13) {
      d.requestsLeft = random(6);
      await d.sync();
      d.requestsLeft = Number.POSITIVE_INFINITY;
      return `${d.name} sync that stops`;
    }
    if (kind === 14 || kind === 20) return `push: ${await push()}`;
    if (kind === 15) {
      const [who, id] = random(2) ? (['alice', mount] as const) : (['bob', shared.id] as const);
      await s.call(who, 'POST', `/mounts/${id}/save`);
      return `${who} save`;
    }
    if (kind > 20) {
      // A user types in the live note, and a different device syncs its own edit immediately after that.
      const other = pick(devices.filter((x) => x !== d));
      if (!d.disk.files.has(BUSY) || !other.disk.files.has(BUSY)) return '';
      if (d.editor?.info.file.path !== BUSY) d.open(BUSY);
      if (other.editor?.info.file.path === BUSY) other.close();
      await other.sync();
      await until(() => d.isLive(BUSY), 300);
      d.write(BUSY, edited(d.disk.text(BUSY)!));
      if (other.disk.files.has(BUSY)) other.write(BUSY, edited(other.disk.text(BUSY)!));
      await other.sync();
      return `${d.name} types in ${BUSY} while ${other.name} syncs it (w${words})`;
    }
    if (kind === 16) {
      await new Promise((r) => setTimeout(r, random(150)));
      return 'wait';
    }
    await d.sync();
    return `${d.name} sync`;
  };

  const files = (d: Device, folder = '') =>
    d.disk
      .paths()
      .filter((p) => p.startsWith(folder))
      .map((p) => [p, d.disk.text(p)]);

  try {
    for (let round = 1; round <= ROUNDS; round++) {
      for (let i = 0; i < STEPS; i++) {
        const text = await step();
        if (text) log.push(text);
      }
      log.push('--- end of the round');
      for (const d of devices) {
        d.online = true;
        d.close();
      }
      expect(await until(() => s.live!.stats().documents === 0), 'the live documents are closed').toBe(true);
      let quiet = false;
      for (let i = 0; i < 6 && !quiet; i++) {
        quiet = true;
        for (const d of devices) {
          const wrote = await d.sync();
          if (wrote === null || wrote.length > 0) quiet = false;
        }
      }
      const story = `seed ${seed}, round ${round}:\n${log.join('\n')}\n`;
      expect(quiet, `${story}the syncs do not end`).toBe(true);
      expect(files(phone), story).toEqual(files(laptop));
      expect(files(bob), story).toEqual(files(laptop, 'Shared/'));
      const all = files(laptop).map(([path, text]) => [path!, wordsIn(text!)] as const);
      const present = new Set(all.flatMap(([, found]) => found));
      const lost = [...written].filter((w) => !present.has(w) && !deleted.has(w));
      expect(lost, `${story}lost`).toEqual([]);
      for (const [path, found] of all) expect(found, `${story}two times in ${path}`).toEqual([...new Set(found)]);
      // The next round examines only its own words, because a user can delete a file with the others.
      log.length = 0;
    }
  } finally {
    for (const d of devices) d.stop();
    await s.close();
  }
}

it.concurrent.each(SEEDS)('random operations lose no text, with the seed %i', (seed) => run(seed), 600_000);
