import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { App } from 'obsidian';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { useService } from '../../service/test/service.ts';
import { ApiClient, type HttpRequest } from '../src/api.ts';
import { AdapterFiles, AdapterState } from '../src/obsidian/adapters.ts';
import { Core } from '../src/obsidian/core.ts';
import { type DeletionParts, Deletions } from '../src/obsidian/deletions.ts';
import type { HeldAnswer } from '../src/obsidian/modals/held-deletions.ts';
import { Syncing } from '../src/obsidian/syncing.ts';
import { Services } from '../src/services.ts';
import { defaultSettings, type HeldDeletions } from '../src/settings.ts';
import { SyncEngine } from '../src/sync/engine.ts';
import { diskAdapter } from './disk-adapter.ts';
import { result } from './fixtures.ts';
import { testCore, testStatus } from './parts.ts';

// docs/design/sync.md, Deletions.

const dialog = vi.hoisted(() => ({
  opened: [] as { paths: string[]; emptied: { folder: string; endLabel: string | null } | null }[],
  answer: async (): Promise<unknown> => null,
}));
vi.mock('../src/obsidian/modals/held-deletions.ts', () => ({
  HeldDeletionsModal: class {
    constructor(_app: unknown, paths: string[], emptied: (typeof dialog.opened)[0]['emptied']) {
      dialog.opened.push({ paths, emptied });
    }
    ask = () => dialog.answer();
  },
}));
vi.mock('../src/obsidian/modals/confirm.ts', () => ({ confirm: async () => false }));

const answer = (a: HeldAnswer | null) => {
  dialog.answer = async () => a;
};

beforeEach(() => {
  dialog.opened = [];
  answer(null);
});

function setup(heldDeletions: HeldDeletions | null, end: ReturnType<DeletionParts['endShare']> = null) {
  const { core, saved } = testCore({ settings: { heldDeletions } });
  let syncs = 0;
  const deletions = new Deletions(core, { syncNow: async () => void syncs++, endShare: () => end, changed: () => {} });
  const taken = () => {
    const { approved, restore } = deletions.take();
    return { approved: [...approved], restore: [...restore] };
  };
  return { core, saved, deletions, taken, syncs: () => syncs };
}

const many = { paths: ['a.md', 'b.md'], emptiedShares: [] };
const emptied = { paths: ['a.md'], emptiedShares: [{ folder: 'Trip', paths: ['Trip/x.md', 'Trip/y.md'] }] };

describe('the answer about held deletions', () => {
  it('Delete all approves exactly the paths that the dialog showed, for one sync', async () => {
    answer('delete');
    const { core, saved, deletions, taken, syncs } = setup(many);
    await deletions.ask();
    expect(dialog.opened).toEqual([{ paths: many.paths, emptied: null }]);
    expect(core.settings.heldDeletions).toBeNull();
    expect(saved.at(-1)!.heldDeletions).toBeNull();
    expect(syncs()).toBe(1);
    expect(taken()).toEqual({ approved: many.paths, restore: [] });
    expect(taken()).toEqual({ approved: [], restore: [] });
  });

  it('Restore all restores also the files of a shared folder, and approves nothing', async () => {
    answer('restore');
    const { deletions, taken, syncs } = setup(emptied);
    await deletions.ask();
    // The shared folder is first, with only its files.
    expect(dialog.opened).toEqual([{ paths: ['Trip/x.md', 'Trip/y.md'], emptied: { folder: 'Trip', endLabel: null } }]);
    expect(taken()).toEqual({ approved: [], restore: ['a.md', 'Trip/x.md', 'Trip/y.md'] });
    expect(syncs()).toBe(1);
  });

  it('a closed dialog keeps the deletions held, and starts no sync', async () => {
    const { core, deletions, taken, syncs } = setup(many);
    await deletions.ask();
    expect(core.settings.heldDeletions).toEqual(many);
    expect(syncs()).toBe(0);
    expect(taken()).toEqual({ approved: [], restore: [] });
  });

  it('the end of the share approves no deletion, and keeps them held if the user cancels it', async () => {
    answer('end-share');
    for (const ended of [false, true]) {
      const { core, deletions, taken, syncs } = setup(emptied, { label: 'Stop sharing', run: async () => ended });
      await deletions.ask();
      expect(dialog.opened.at(-1)!.emptied!.endLabel).toBe('Stop sharing');
      expect(core.settings.heldDeletions).toEqual(ended ? null : emptied);
      expect(syncs()).toBe(ended ? 1 : 0);
      expect(taken()).toEqual({ approved: [], restore: [] });
    }
  });
});

describe('after a sync', () => {
  it('held deletions are stored and open one dialog, also after more syncs', async () => {
    let close: (a: null) => void = () => {};
    dialog.answer = () =>
      new Promise((r) => {
        close = r;
      });
    const { core, deletions } = setup(null);
    const results = [result({ heldDeletions: ['a.md'] }), result({ heldDeletions: ['Trip/b.md'] })];
    await deletions.synced(results);
    await deletions.synced(results);
    expect(core.settings.heldDeletions).toEqual({ paths: ['a.md', 'Trip/b.md'], emptiedShares: [] });
    expect(dialog.opened).toHaveLength(1);
    close(null);
  });

  it('without held deletions, the earlier ones go away and there is no dialog', async () => {
    const { core, deletions } = setup(many);
    await deletions.synced([result()]);
    expect(core.settings.heldDeletions).toBeNull();
    expect(dialog.opened).toEqual([]);
  });
});

describe('many deletions on a device, with the service', () => {
  const s = useService({ people: ['alice'] });

  /** A device of alice as main.ts makes it, with a limit of 2 deletions, and 5 notes that synced. */
  async function device(name: string) {
    const { vault, mount } = await s.vaultWithRepo('alice', name);
    const dir = join(s.root, `device-${name}`);
    await mkdir(dir);
    const transport = async (req: HttpRequest) => {
      const res = await s.app.request(req.url, req as RequestInit);
      return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
    };
    const settings = {
      ...defaultSettings(false),
      token: s.tokens.alice!,
      service: 'key',
      vaultId: vault.id,
      username: 'alice',
    };
    Object.assign(settings, { maxDeletions: 2 });
    const api = new ApiClient(s.url, settings.token, transport);
    const services = new Services({
      home: api,
      transport,
      deviceName: () => '',
      sessions: () => ({}),
      save: async () => {},
    });
    const app = { vault: { configDir: '.obsidian' } } as unknown as App;
    const pluginDir = '.obsidian/plugins/vault-collab';
    const core = new Core({ app, settings, store: async () => {}, api, services, pluginDir });
    const adapter = diskAdapter(dir);
    const state = new AdapterState(adapter, pluginDir);
    const deletions: Deletions = new Deletions(core, {
      syncNow: () => syncing.syncNow(),
      endShare: () => null,
      changed: () => {},
    });
    const syncing: Syncing = new Syncing(core, {
      deletions,
      engine: new SyncEngine(new AdapterFiles(adapter), services, state, parseYaml),
      state,
      status: testStatus().status,
      isLive: () => false,
      written: async () => {},
      remoteMoved: () => {},
    });
    const paths = ['a.md', 'b.md', 'c.md', 'd.md', 'keep.md'];
    for (const p of paths) {
      await mkdir(dirname(join(dir, p)), { recursive: true });
      await writeFile(join(dir, p), `${p}\n`);
    }
    await syncing.sync(true);
    return {
      core,
      deletions,
      syncing,
      gone: paths.slice(0, 4),
      deleteFour: () => Promise.all(paths.slice(0, 4).map((p) => rm(join(dir, p)))),
      here: () => paths.filter((p) => existsSync(join(dir, p))),
      there: async () => (await api.tree(mount)).files.map((f) => f.path).sort(),
    };
  }

  it('stay on this device until the user approves them', async () => {
    const d = await device('Approved');
    await d.deleteFour();
    await d.syncing.sync(true);
    await d.syncing.sync(true);
    expect(await d.there()).toHaveLength(5);
    expect(d.core.settings.heldDeletions?.paths.sort()).toEqual(d.gone);

    answer('delete');
    await d.deletions.ask();
    expect(await d.there()).toEqual(['keep.md']);
    expect(d.core.settings.heldDeletions).toBeNull();
  });

  it('come back on this device when the user restores them', async () => {
    const d = await device('Restored');
    await d.deleteFour();
    await d.syncing.sync(true);
    answer('restore');
    await d.deletions.ask();
    expect(d.here()).toHaveLength(5);
    expect(await d.there()).toHaveLength(5);
    expect(d.core.settings.heldDeletions).toBeNull();
  });
});
