import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type App, Notice } from 'obsidian';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { bootstrapAdmin, createApp } from '../../service/src/app.ts';
import { Db } from '../../service/src/db.ts';
import { git } from '../../service/src/git/exec.ts';
import { ApiClient, type HttpRequest } from '../src/api.ts';
import { AccountCommands, type AccountParts } from '../src/obsidian/account.ts';
import { AdapterFiles, AdapterState } from '../src/obsidian/adapters.ts';
import { Core } from '../src/obsidian/core.ts';
import { Services } from '../src/services.ts';
import { defaultSettings } from '../src/settings.ts';
import { mountContexts } from '../src/sync/contexts.ts';
import { SyncEngine } from '../src/sync/engine.ts';
import { diskAdapter } from './disk-adapter.ts';

// Tests the login and the selection of a vault (obsidian/account.ts) with real
// files, against two real services. The setup of the two services is the same.
// Thus their ids are the same.

/** The answers of the dialogs. */
const answers = vi.hoisted(() => ({
  login: {} as object,
  vault: null as object | null,
  asked: 0,
  meanwhile: async () => {},
}));
vi.mock('../src/obsidian/modals/confirm.ts', () => ({ confirm: async () => false }));
vi.mock('../src/obsidian/modals/login.ts', () => ({
  LoginModal: class {
    ask = async () => ({ serviceUrl: '', username: '', password: '', setup: '', invite: '', ...answers.login });
  },
}));
vi.mock('../src/obsidian/modals/vault-picker.ts', () => ({
  VaultPickerModal: class {
    ask = async () => {
      answers.asked++;
      await answers.meanwhile();
      return answers.vault;
    };
  },
}));

const HOME = 'http://home.test';
const OTHER = 'http://other.test';
/** HOME after a move to a different address. */
const MOVED = 'https://colab.example';
const PLUGIN_DIR = '.obsidian/plugins/vault-colab';
const shown = (Notice as unknown as { shown: string[] }).shown;

let root: string;
const dbs: Db[] = [];
const apps = new Map<string, ReturnType<typeof createApp>['app']>();

const transport = async (req: HttpRequest) => {
  const app = apps.get(new URL(req.url).origin)!;
  const init: RequestInit = { method: req.method, headers: req.headers };
  if (req.body !== undefined) init.body = req.body;
  const res = await app.request(req.url, init);
  return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
};

/** A client that is logged in as a user of a service. */
async function user(url: string, name: string): Promise<ApiClient> {
  const api = new ApiClient(url, null, transport);
  api.token = (await api.login(name, `${name}-password`, 'test')).token;
  return api;
}

/** A vault with a repo of its own. */
async function newVault(api: ApiClient, name: string): Promise<number> {
  const remote = join(root, `${new URL(api.baseUrl).host}-${name}.git`);
  await git(['init', '--quiet', '--bare', '--initial-branch=main', remote]);
  const repo = await api.createRepo({ url: remote, branch: 'main', auth_kind: 'none' });
  await api.verifyRepo(repo.id);
  const { id } = await api.createVault(name);
  await api.setRoot(id, repo.id);
  return id;
}

async function paths(api: ApiClient, vaultId: number): Promise<string[]> {
  const vault = (await api.me()).vaults.find((v) => v.id === vaultId)!;
  return (await api.tree(vault.mounts[0]!.id)).files.map((f) => f.path).sort();
}

let devices = 0;

/** An Obsidian vault with the plugin: its settings, files and commands. */
async function newDevice() {
  const dir = join(root, `device-${++devices}`);
  await mkdir(dir);
  const adapter = diskAdapter(dir);
  const state = new AdapterState(adapter, PLUGIN_DIR);
  const settings = defaultSettings(false);
  const api = new ApiClient('', null, transport);
  const services = new Services({
    home: api,
    transport,
    deviceName: () => 'test',
    sessions: () => settings.remoteSessions,
    save: async () => {},
  });
  const app = { vault: { configDir: '.obsidian', getName: () => 'Notes' } } as unknown as App;
  const core = new Core({ app, settings, store: async () => {}, api, services, pluginDir: PLUGIN_DIR });
  const account = new AccountCommands(core, {
    status: { render: () => {} },
    events: { stopRemote: () => {}, restart: () => {} },
    repos: {},
    syncSoon: () => {},
    connect: (url: string, token: string | null) => new ApiClient(url, token, transport),
    forgetSynced: () => state.forget(),
  } as unknown as AccountParts);
  const engine = new SyncEngine(new AdapterFiles(adapter), services, state, parseYaml);
  return {
    dir,
    settings,
    core,
    account,
    state,
    async put(path: string, text = `${path}\n`) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), text);
    },
    logIn: (url: string, name: string, more: object = {}) => {
      answers.login = { serviceUrl: url, username: name, password: `${name}-password`, ...more };
      return account.logIn();
    },
    /** The same as in the class Syncing. */
    async sync() {
      await core.refreshMe();
      settings.service ??= await api.service();
      const vault = core.currentVault()!;
      await core.rememberSynced(vault);
      const options = { configDir: '.obsidian', pluginDir: PLUGIN_DIR, username: settings.username, renames: [] };
      for (const m of mountContexts(vault, options)) await engine.syncMount(m);
    },
  };
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-colab-account-'));
  for (const url of [HOME, OTHER]) {
    const dir = join(root, new URL(url).host);
    const config = {
      port: 0,
      dataDir: dir,
      dbFile: join(root, `${new URL(url).host}.sqlite`),
      clonesDir: join(dir, 'clones'),
      masterKey: Buffer.alloc(32, 3),
      publicHost: 'colab.example',
      adminPassword: 'admin-password',
      allowLocalRemotes: true,
      fetchIntervalMs: 0,
      workBackupMs: 0,
      autosaveHour: null,
      backupDir: join(dir, 'backup'),
      backupIntervalMs: 0,
      maxFileBytes: 1024 * 1024,
      rateLimits: { commitsPerMinute: 10_000, readsPerMinute: 100_000, loginsPerMinute: 10_000 },
    };
    const db = new Db(config.dbFile);
    dbs.push(db);
    await bootstrapAdmin(db, config);
    apps.set(url, createApp(db, config).app);
    const admin = await user(url, 'admin');
    for (const name of ['alice', 'bob']) {
      const { token } = await admin.createInvite();
      await admin.register({ invite: token, username: name, password: `${name}-password`, author_name: name });
    }
  }
  apps.set(MOVED, apps.get(HOME)!);
});

afterAll(async () => {
  for (const db of dbs) db.close();
  await rm(root, { recursive: true, force: true });
});

beforeEach(() => {
  shown.length = 0;
  answers.asked = 0;
  answers.vault = null;
  answers.meanwhile = async () => {};
});

describe('an Obsidian vault that synced a vault', () => {
  let alice: ApiClient;
  let notes: number;
  let work: number;
  let device: Awaited<ReturnType<typeof newDevice>>;

  beforeAll(async () => {
    alice = await user(HOME, 'alice');
    notes = await newVault(alice, 'Notes');
    work = await newVault(alice, 'Work');
    // The same ids at the other service, for other vaults.
    expect(await newVault(await user(OTHER, 'alice'), 'Notes')).toBe(notes);
    device = await newDevice();
    answers.vault = { id: notes };
    await device.logIn(HOME, 'alice');
    await device.put('Mine.md');
    await device.sync();
  });

  it('records the vault with its service, which has its own key', async () => {
    expect(await paths(alice, notes)).toEqual(['Mine.md']);
    const key = await alice.service();
    expect(device.settings.syncedVault).toEqual({ service: key, url: HOME, username: 'alice', id: notes });
    expect(key).toBeTruthy();
    expect(await new ApiClient(OTHER, null, transport).service()).not.toBe(key);
  });

  it('rejects a different vault in Choose, without a dialog', async () => {
    answers.vault = { id: work };
    await device.account.chooseVault();
    expect(answers.asked).toBe(0);
    expect(device.settings.vaultId).toBe(notes);
    expect(shown).toEqual([expect.stringContaining('This Obsidian vault syncs Notes.')]);
  });

  it('rejects a different vault when the first sync occurred while the dialog was open', async () => {
    const fresh = await newDevice();
    answers.vault = { id: notes };
    await fresh.logIn(HOME, 'alice');
    answers.vault = { id: work };
    answers.meanwhile = () => fresh.sync();
    await fresh.account.chooseVault();
    expect(answers.asked).toBe(2);
    expect(fresh.settings.vaultId).toBe(notes);
    expect(shown.at(-1)).toContain('This Obsidian vault syncs Notes.');
  });

  it('continues with the vault after a logout and a login, also at a new address of the service', async () => {
    await device.account.logOut();
    for (const url of [MOVED, HOME]) {
      await device.logIn(url, 'alice');
      expect(device.settings).toMatchObject({ serviceUrl: url, vaultId: notes });
      expect(device.settings.token).not.toBeNull();
      await device.sync();
      expect(device.settings.syncedVault?.url).toBe(url);
    }
    expect(answers.asked).toBe(0);
    expect(await paths(alice, notes)).toEqual(['Mine.md']);
  });

  it('rejects a different account and a different service, and keeps its session', async () => {
    const { token } = device.settings;
    const sessions = async (api: ApiClient) => (await api.sessions()).length;
    const bob = await user(HOME, 'bob');
    const before = await sessions(bob);
    for (const [url, name] of [
      [HOME, 'bob'],
      [OTHER, 'alice'],
    ] as const) {
      await device.logIn(url, name);
      expect(shown.at(-1)).toContain(`syncs a vault of alice at ${HOME}`);
      expect(device.settings).toMatchObject({ token, serviceUrl: HOME, username: 'alice', vaultId: notes });
      expect(device.core.api).toMatchObject({ token, baseUrl: HOME });
    }
    // The session that found the owner of the account ended again.
    expect(await sessions(bob)).toBe(before);
    expect(await device.core.refreshMe()).not.toBeNull();
  });

  it('does not use an invite, or a setup link of a different service', async () => {
    const invite = (await (await user(HOME, 'admin')).createInvite()).token;
    await device.logIn(HOME, 'carol', { invite });
    expect(shown.at(-1)).toContain('syncs a vault of alice');
    await new ApiClient(HOME, null, transport).register({
      invite,
      username: 'carol',
      password: 'carol-password',
      author_name: 'Carol',
    });

    const there = await user(OTHER, 'alice');
    const code = (await there.ownSetupLink(null)).code;
    await device.logIn(OTHER, '', { setup: code });
    expect(shown.at(-1)).toContain('syncs a vault of alice');
    expect((await new ApiClient(OTHER, null, transport).setup(code, 'elsewhere')).user.username).toBe('alice');
  });

  it('continues to sync the vault when a setup link is for a different vault, and tells the user', async () => {
    const code = (await alice.ownSetupLink(work)).code;
    await device.logIn(HOME, '', { setup: code });
    expect(device.settings.vaultId).toBe(notes);
    expect(shown.at(-1)).toContain('continues to sync Notes');
  });

  it('keeps the session when a login is not successful', async () => {
    const { token } = device.settings;
    await device.logIn(HOME, 'alice', { password: 'mistyped' });
    expect(shown.at(-1)).toContain('Cannot log in');
    expect(device.core.api.token).toBe(token);
    expect(await device.core.refreshMe()).not.toBeNull();
  });

  it('accepts a different vault after the first one is deleted, and keeps no data that can delete or hide a file', async () => {
    const gone = await newVault(alice, 'Gone');
    const moving = await newDevice();
    answers.vault = { id: gone };
    await moving.logIn(HOME, 'alice');
    await moving.put('Kept.md');
    await moving.sync();
    expect(await moving.state.any()).toBe(true);
    moving.settings.pendingRenames.push(['a.md', 'b.md']);
    moving.settings.liveBases['Kept.md'] = 'sha';
    const headers = { authorization: `Bearer ${alice.token}` };
    await transport({ method: 'DELETE', url: `${HOME}/vaults/${gone}`, headers });

    const other = await newDevice();
    answers.vault = { id: work };
    await other.logIn(HOME, 'alice');
    await other.put('Work.md');
    await other.sync();

    await moving.account.chooseVault();
    expect(moving.settings).toMatchObject({ vaultId: work, syncedVault: null, pendingRenames: [], liveBases: {} });
    expect(await moving.state.any()).toBe(false);
    await moving.sync();
    expect(await paths(alice, work)).toEqual(['Kept.md', 'Work.md']);
    expect((await readdir(moving.dir)).filter((f) => f.endsWith('.md')).sort()).toEqual(['Kept.md', 'Work.md']);
  });
});
