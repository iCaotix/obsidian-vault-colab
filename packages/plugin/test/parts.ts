import type { MeResponse, VaultInfo } from '@vault-collab/shared';
import { type App, Notice } from 'obsidian';
import type { ApiClient } from '../src/api.ts';
import type { AdapterState } from '../src/obsidian/adapters.ts';
import { Core } from '../src/obsidian/core.ts';
import type { StatusBar } from '../src/obsidian/status-bar.ts';
import type { Services } from '../src/services.ts';
import { defaultSettings, type Settings } from '../src/settings.ts';
import type { MountState } from '../src/sync/types.ts';
import { mount, vault } from './fixtures.ts';

// The core for tests of one part in obsidian/, without a service. A test gives
// only the answers of the service that it uses.

/** The texts of all the notices. Make it empty before each test. */
export const shown = (Notice as unknown as { shown: string[] }).shown;

/** The vault of alice: her repo, a folder that bob shares, and a folder that she can only read. */
export const notes: VaultInfo = {
  ...vault(
    mount({ id: 1, kind: 'root', repo_id: 7 }),
    mount({ id: 2, kind: 'share', name: 'Trip', shared_by: 'bob' }),
    mount({ id: 3, kind: 'share', name: 'Books', shared_by: 'bob', mode: 'ro' }),
  ),
  id: 5,
};

export function testCore(
  o: { me?: Partial<MeResponse>; settings?: Partial<Settings>; api?: object; services?: object } = {},
) {
  const me = {
    user: { id: 1, username: 'alice', is_admin: false },
    vaults: [notes],
    repos: [],
    shares_owned: [],
    shares_offered: [],
    remote_offers: [],
    snapshots: [],
    limits: {
      max_file_bytes: 25 * 1024 ** 2,
      max_commit_bytes: 8 * 1024 ** 2,
      max_inline_bytes: 1024 ** 2,
      max_piece_bytes: 4 * 1024 ** 2,
      max_changes_per_commit: 50,
    },
    ...o.me,
  };
  /** The ids of the commands of Obsidian that ran. */
  const commands: string[] = [];
  const app = {
    vault: { configDir: '.obsidian', getName: () => 'Notes' },
    commands: { executeCommandById: (id: string) => commands.push(id) },
  } as unknown as App;
  const saved: Settings[] = [];
  const core = new Core({
    app,
    settings: { ...defaultSettings(false), token: 't', service: 'key', vaultId: 5, username: 'alice', ...o.settings },
    store: async (s) => void saved.push(structuredClone(s)),
    api: { me: async () => structuredClone(me), ...o.api } as unknown as ApiClient,
    services: { setVault: () => {}, forget: () => {}, heads: async () => [], ...o.services } as unknown as Services,
    pluginDir: '.obsidian/plugins/vault-collab',
  });
  return { core, saved, commands };
}

/** Keeps the lines of the status bar. */
export function testStatus() {
  const lines: (string | undefined)[] = [];
  const status = { render: (text?: string) => lines.push(text), synced: () => {}, heads: () => {} };
  return { lines, status: status as unknown as StatusBar };
}

export function testState(states: Record<number, MountState> = {}) {
  const kept: string[][] = [];
  const state = {
    load: async (id: number) => states[id] ?? null,
    gcBase: async (keep: ReadonlySet<string>) => void kept.push([...keep].sort()),
  };
  return { kept, state: state as unknown as AdapterState };
}
