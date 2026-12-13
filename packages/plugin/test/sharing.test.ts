import type { MeResponse } from '@vault-colab/shared';
import { type App, TFolder } from 'obsidian';
import { describe, expect, it } from 'vitest';
import type { ApiClient } from '../src/api.ts';
import { Core } from '../src/obsidian/core.ts';
import { ShareCommands } from '../src/obsidian/sharing.ts';
import type { Services } from '../src/services.ts';
import { defaultSettings } from '../src/settings.ts';
import { mount, vault } from './fixtures.ts';

// Tests the rename of a shared folder in the vault (obsidian/sharing.ts). Until
// the service has the new name, a note in the folder must still belong to the
// mount of the share. The reason is that a live editor that follows the rename
// asks immediately. Without this, in a vault with its own repo, the note goes
// live as a new, empty document of that repo. The text of the note then goes
// away from the editor.

function setup(renameMount: (id: number, name: string) => Promise<void>) {
  const notes = {
    ...vault(mount({ id: 1, kind: 'root', repo_id: 7 }), mount({ id: 2, kind: 'share', name: 'Trip' })),
    id: 5,
  };
  const me = { user: { id: 1, username: 'bob' }, vaults: [notes], repos: [], shares_owned: [], shares_offered: [] };
  const renamedBack: [string, string][] = [];
  const app = {
    vault: { configDir: '.obsidian' },
    fileManager: { renameFile: async (f: { path: string }, to: string) => void renamedBack.push([f.path, to]) },
  } as unknown as App;
  const api = { me: async () => structuredClone(me), renameMount } as unknown as ApiClient;
  const services = { setVault: () => {}, forget: () => {} } as unknown as Services;
  const settings = { ...defaultSettings(false), token: 't', vaultId: 5, username: 'bob' };
  const core = new Core({
    app,
    settings,
    store: async () => {},
    api,
    services,
    pluginDir: '.obsidian/plugins/vault-colab',
  });
  core.me = structuredClone(me) as unknown as MeResponse;
  const folder = (path: string) => Object.assign(new TFolder(), { path });
  return { core, shares: new ShareCommands(core, async () => {}), folder, renamedBack };
}

describe('the rename of a shared folder', () => {
  it('keeps its notes in the share mount while the service renames it', async () => {
    let answer: () => void = () => {};
    const asked: [number, string][] = [];
    const { core, shares, folder } = setup((id, name) => {
      asked.push([id, name]);
      return new Promise<void>((resolve) => {
        answer = resolve;
      });
    });
    const renaming = shares.renamed(folder('Holiday'), 'Trip');
    // There is no answer from the service at this time.
    expect(core.mountOf('Holiday/Packing.md')).toEqual({ id: 2, mountPath: 'Packing.md' });
    expect(core.mountOf('Trip/Packing.md')).toEqual({ id: 1, mountPath: 'Trip/Packing.md' });
    answer();
    await renaming;
    expect(asked).toEqual([[2, 'Holiday']]);
  });

  it('restores the old name and the folder when the service rejects the rename', async () => {
    const { core, shares, folder, renamedBack } = setup(async () => {
      throw new Error('name taken');
    });
    await shares.renamed(folder('Holiday'), 'Trip');
    expect(core.mountOf('Trip/Packing.md')).toEqual({ id: 2, mountPath: 'Packing.md' });
    expect(renamedBack).toEqual([['Holiday', 'Trip']]);
  });
});
