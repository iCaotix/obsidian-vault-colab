import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { VaultInfo } from '@vault-collab/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adoptOldPlugin, oldPluginEnabled } from '../src/obsidian/old-name.ts';
import { type Secrets, TOKENS_SECRET } from '../src/settings.ts';
import { mountContexts } from '../src/sync/contexts.ts';
import { diskAdapter } from './disk-adapter.ts';

const OLD = '.obsidian/plugins/vault-colab';
const NEW = '.obsidian/plugins/vault-collab';

let root: string;
let entries: Record<string, string>;
const secrets: Secrets = {
  getSecret: (id) => entries[id] ?? null,
  setSecret: (id, secret) => {
    entries[id] = secret;
  },
};

async function put(path: string, text: string) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text);
}
const text = (path: string) => readFile(join(root, path), 'utf8');
const has = (path: string) => existsSync(join(root, path));
const adopt = () => adoptOldPlugin(diskAdapter(root), '.obsidian', NEW, secrets);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-collab-old-name-'));
  entries = { 'vault-colab-tokens': 'old tokens' };
  await put(`${NEW}/main.js`, '');
  await put(`${OLD}/main.js`, '');
  await put(`${OLD}/data.json`, '{"username":"alice"}');
  await put(`${OLD}/state/mount-1.json`, 'state');
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe('the data of the plugin with the old ID', () => {
  it('moves to this plugin: the settings, the sync state and the session tokens', async () => {
    await adopt();
    expect(await text(`${NEW}/data.json`)).toBe('{"username":"alice"}');
    expect(await text(`${NEW}/state/mount-1.json`)).toBe('state');
    expect(entries).toEqual({ [TOKENS_SECRET]: 'old tokens', 'vault-colab-tokens': '' });
    expect(has(`${OLD}/data.json`)).toBe(false);
    expect(has(`${OLD}/state`)).toBe(false);
    expect(has(`${OLD}/main.js`)).toBe(true);
  });

  it('continues a move that stopped before data.json', async () => {
    await put(`${NEW}/state/mount-1.json`, 'moved');
    await rm(join(root, OLD, 'state'), { recursive: true });
    entries = { [TOKENS_SECRET]: 'old tokens', 'vault-colab-tokens': '' };
    await adopt();
    expect(await text(`${NEW}/data.json`)).toBe('{"username":"alice"}');
    expect(await text(`${NEW}/state/mount-1.json`)).toBe('moved');
    expect(entries[TOKENS_SECRET]).toBe('old tokens');
  });

  it('stays if this plugin has its own data, and if there is no old data', async () => {
    await put(`${NEW}/data.json`, '{"username":"bob"}');
    await adopt();
    expect(await text(`${NEW}/data.json`)).toBe('{"username":"bob"}');
    expect(has(`${NEW}/state`)).toBe(false);
    expect(entries[TOKENS_SECRET]).toBeUndefined();

    await rm(join(root, NEW, 'data.json'));
    await rm(join(root, OLD), { recursive: true });
    await adopt();
    expect(has(`${NEW}/data.json`)).toBe(false);
  });

  it('never syncs, but its code files do', () => {
    const vault = { id: 1, name: 'V', mounts: [{ id: 1, kind: 'root', mode: 'rw' }] } as unknown as VaultInfo;
    const [mount] = mountContexts(vault, { configDir: '.obsidian', pluginDir: NEW, username: 'alice', renames: [] });
    for (const dir of [OLD, NEW]) {
      expect(mount!.exclude(`${dir}/data.json`)).toBe(true);
      expect(mount!.exclude(`${dir}/state/mount-1.json`)).toBe(true);
      expect(mount!.exclude(`${dir}/main.js`)).toBe(false);
    }
  });
});

describe('oldPluginEnabled', () => {
  const enabled = () => oldPluginEnabled(diskAdapter(root), '.obsidian');

  it('is true only if Obsidian loads the plugin with the old ID', async () => {
    expect(await enabled()).toBe(false);
    await put('.obsidian/community-plugins.json', '["vault-collab"]');
    expect(await enabled()).toBe(false);
    await put('.obsidian/community-plugins.json', '["vault-colab","vault-collab"]');
    expect(await enabled()).toBe(true);
    await rm(join(root, OLD, 'main.js'));
    expect(await enabled()).toBe(false);
  });

  it('is false for a list that is not readable', async () => {
    await put('.obsidian/community-plugins.json', 'not json');
    expect(await enabled()).toBe(false);
  });
});
