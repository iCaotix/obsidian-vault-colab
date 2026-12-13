import type { MeResponse, VaultInfo } from '@vault-colab/shared';
import type { App } from 'obsidian';
import { describe, expect, it } from 'vitest';
import { type ApiClient, ApiError } from '../src/api.ts';
import { Core } from '../src/obsidian/core.ts';
import type { Services } from '../src/services.ts';
import { defaultSettings, type Settings } from '../src/settings.ts';
import { mount, vault } from './fixtures.ts';

// The data that the parts of the plugin share (obsidian/core.ts). The tests
// include /me and its vault, the end of a session by the service, and the mount
// that contains a vault path. Obsidian, the client and the services are
// replaced with test objects.

const notes = {
  ...vault(mount({ id: 1, kind: 'root', repo_id: 7 }), mount({ id: 2, kind: 'share', name: 'Trip' })),
  id: 5,
};

function core(answer: () => Promise<MeResponse>) {
  const settings: Settings = { ...defaultSettings(false), token: 'session', vaultId: 5, username: 'alice' };
  const saved: Settings[] = [];
  const api = { token: 'session', me: answer } as unknown as ApiClient;
  const told = { vault: undefined as VaultInfo | null | undefined, forgot: 0 };
  const services = {
    setVault: (v: VaultInfo | null) => {
      told.vault = v;
    },
    forget: () => {
      told.forgot++;
    },
  } as unknown as Services;
  const app = { vault: { configDir: '.obsidian' } } as unknown as App;
  const c = new Core({
    app,
    settings,
    store: async (s) => void saved.push(structuredClone(s)),
    api,
    services,
    pluginDir: '.obsidian/plugins/vault-colab',
  });
  return { c, api, saved, told };
}

const me = (vaults: VaultInfo[]): MeResponse =>
  ({
    user: { id: 1, username: 'alice' },
    vaults,
    repos: [],
    shares_owned: [],
    shares_offered: [],
  }) as unknown as MeResponse;

describe('Core', () => {
  it('reads /me, gives this vault to the services, and calls the listeners', async () => {
    const { c, told } = core(async () => me([notes]));
    let heard = 0;
    c.onMe(() => heard++);
    expect(await c.refreshMe()).not.toBeNull();
    expect(c.currentVault()?.id).toBe(5);
    expect(told.vault?.id).toBe(5);
    expect(heard).toBe(1);
  });

  it('deletes a session that the service ended, and tells the parts that used it', async () => {
    const { c, api, saved, told } = core(async () => {
      throw new ApiError(401, { error: 'unauthenticated' });
    });
    let closed = 0;
    c.onForget(() => {
      // For these parts, the session already does not exist.
      expect(c.settings.token).toBeNull();
      closed++;
    });
    expect(await c.refreshMe()).toBeNull();
    expect(closed).toBe(1);
    expect(told.forgot).toBe(1);
    expect(api.token).toBeNull();
    expect(saved.at(-1)?.token).toBeNull();
  });

  it('keeps the session when there is only no connection to the service', async () => {
    const { c, saved } = core(async () => {
      throw new ApiError(503, null);
    });
    let closed = 0;
    c.onForget(() => closed++);
    expect(await c.refreshMe()).toBeNull();
    expect(closed).toBe(0);
    expect(c.settings.token).toBe('session');
    expect(saved).toEqual([]);
  });

  it('makes sure that there is a login and a vault before a command runs', async () => {
    const { c } = core(async () => me([notes]));
    expect(c.requireVault()).toBe(true);
    c.settings.vaultId = null;
    expect(c.requireVault()).toBe(false);
    c.settings.token = null;
    expect(c.requireVault()).toBe(false);
  });

  it('finds the mount of a vault path, and finds none for ignored files and the files of the plugin', async () => {
    const { c } = core(async () => me([notes]));
    expect(c.mountOf('Notes/a.md')).toBeNull();
    await c.refreshMe();
    expect(c.mountOf('Notes/a.md')).toEqual({ id: 1, mountPath: 'Notes/a.md' });
    expect(c.mountOf('Trip/Packing.md')).toEqual({ id: 2, mountPath: 'Packing.md' });
    expect(c.mountOf('.obsidian/plugins/vault-colab/data.json')).toBeNull();
    c.settings.ignore = '*.cache';
    expect(c.mountOf('Notes/x.cache')).toBeNull();
    expect(c.ignored('Notes/x.cache')).toBe(true);
  });
});
