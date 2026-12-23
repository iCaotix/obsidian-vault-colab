import type { OwnSnapshotInfo, SnapshotShare } from '@vault-collab/shared';
import { type TAbstractFile, TFile } from 'obsidian';
import { beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../src/api-error.ts';
import { WebPageCommands } from '../src/obsidian/web-pages.ts';
import type { Settings } from '../src/settings.ts';
import { shown, testCore } from './parts.ts';

const share = (path: string | null, vault_id: number | null = 5): SnapshotShare => ({
  key: 'k',
  title: 'Rome',
  path,
  vault_id,
});

const page = (own: SnapshotShare | null): OwnSnapshotInfo => ({
  id: 'p',
  size_bytes: 10,
  created_at: '2026-12-01T00:00:00Z',
  updated_at: null,
  expires_at: null,
  share: own,
});

const note = (path: string) => Object.assign(new TFile(), { path, extension: 'md', basename: 'Rome' });

/** `snapshots` is the list on the service. A test can change it. */
function setup(o: { snapshots: OwnSnapshotInfo[]; settings?: Partial<Settings>; files?: TAbstractFile[] }) {
  const { snapshots } = o;
  const net = { online: true, knowsShares: true };
  const connected = () => {
    if (!net.online) throw new Error('offline');
  };
  const limits = { max_snapshot_bytes: 1000, snapshot_quota_bytes: 1000 };
  const base = testCore();
  const parts = testCore({
    settings: { serviceUrl: 'https://a', ...o.settings },
    api: {
      me: async () => {
        connected();
        const me = await base.core.api.me();
        return { ...me, limits: { ...me.limits, ...limits }, snapshots: structuredClone(snapshots) };
      },
      setSnapshotShare: async (id: string, value: SnapshotShare) => {
        connected();
        const found = snapshots.find((p) => p.id === id);
        if (!found || !net.knowsShares) throw new ApiError(404, { error: 'not_found' });
        found.share = value;
      },
    },
  });
  Object.assign(parts.core.app.vault, {
    getAbstractFileByPath: (path: string) => o.files?.find((f) => f.path === path) ?? null,
  });
  return { ...parts, net, commands: new WebPageCommands(parts.core, async () => {}) };
}

/** The commands send to the service after a /me answer, and no test function waits for it. */
const settled = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
  shown.length = 0;
});

describe('the update of a web page', () => {
  it('is possible on each device with the vault of the page', async () => {
    const { commands } = setup({ snapshots: [page(share('Rome.md'))], files: [note('Rome.md')] });
    expect(await commands.findForUpdate('p')).toMatchObject({
      key: 'k',
      target: { path: 'Rome.md' },
      info: { id: 'p' },
    });
    expect(commands.canUpdate(page(share('Rome.md')))).toBe(true);
    expect(commands.canUpdate(page(share('Rome.md', 6)))).toBe(false);
    expect(commands.canUpdate(page(share(null)))).toBe(false);
    expect(commands.canUpdate(page(null))).toBe(false);
    expect(commands.link(page(share(null, null)))).toBe('https://a/s/p#k');
    expect(commands.link(page(null))).toBeNull();
  });

  it('tells why it is not possible', async () => {
    const find = async (o: Parameters<typeof setup>[0]) => setup(o).commands.findForUpdate('p');
    const gone = 'This web page is not on the service now.';
    expect(await find({ snapshots: [] })).toBe(gone);
    expect(await find({ snapshots: [page(null)] })).toBe(gone);
    expect(await find({ snapshots: [page(share('Rome.md'))] })).toBe(
      'Cannot update the web page: Rome.md is not in this vault now.',
    );
    // The note is in a folder of a different person now.
    expect(await find({ snapshots: [page(share('Trip/Rome.md'))], files: [note('Trip/Rome.md')] })).toBe(
      'You can share as a web page only notes that are in your own repo.',
    );
    const { commands, net } = setup({ snapshots: [page(share('Rome.md'))] });
    net.online = false;
    expect(await commands.findForUpdate('p')).toBe('Cannot reach Vault Collab.');
  });
});

describe('the devices of a user', () => {
  it('get the new path after a rename, also after a time without a connection', async () => {
    const snapshots = [page(share('Rome.md'))];
    const { commands, core, net } = setup({ snapshots });
    await core.refreshMe();
    await commands.renamed(note('.obsidian/plugins/vault-collab/state/old'), 'Rome.md');
    await commands.renamed(note('b.md'), 'a.md');
    await settled();
    expect(snapshots[0]?.share?.path).toBe('Rome.md');
    expect(core.settings.webPageRenames).toEqual([]);

    await commands.renamed(note('Italy/Rome.md'), 'Rome.md');
    await settled();
    expect(snapshots[0]?.share).toEqual(share('Italy/Rome.md'));

    net.online = false;
    await commands.renamed(note('Italy/Roma.md'), 'Italy/Rome.md');
    await commands.renamed(note('Roma.md'), 'Italy/Roma.md');
    await settled();
    expect(core.settings.webPageRenames).toHaveLength(2);
    net.online = true;
    await core.refreshMe();
    await settled();
    expect(snapshots[0]?.share).toEqual({ ...share('Roma.md'), title: 'Roma' });
    expect(core.me?.snapshots[0]?.share?.path).toBe('Roma.md');
    expect(core.settings.webPageRenames).toEqual([]);
  });

  it('get a key that only one device had, and this device forgets it only when the service has it', async () => {
    const snapshots = [page(null)];
    const entry = { key: 'k', service: 'https://a', username: 'alice', title: 'Rome', created_at: 't' };
    const { commands, core, saved, net } = setup({ snapshots, settings: { webPages: { p: entry, deleted: entry } } });
    // A service without this function answers 404.
    net.knowsShares = false;
    await core.refreshMe();
    await settled();
    expect(core.settings.webPages).toEqual({ p: entry });
    net.knowsShares = true;
    await core.refreshMe();
    await settled();
    expect(snapshots[0]?.share).toEqual(share(null, null));
    expect(saved.at(-1)?.webPages).toEqual({});
    expect(commands.pages()[0]?.share?.title).toBe('Rome');
  });
});
