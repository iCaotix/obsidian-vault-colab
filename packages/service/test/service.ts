import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RepoInfo, SaveResponse, TreeResponse, VaultInfo } from '@vault-colab/shared';
import { afterAll, beforeAll } from 'vitest';
import { bootstrapAdmin, createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { Db } from '../src/db.ts';
import { git } from '../src/git/exec.ts';

// One service in this process for one describe block, with its own folder,
// database and people, so no block depends on what another block did. The
// requests go to the Hono app directly, without a port.

export const ADMIN_PASSWORD = 'admin-password-123';

/** The password a person of the fixture registers with. */
export const passwordOf = (username: string) => `${username}-password`;

/** A person's author name: the username with a capital letter. */
const authorOf = (username: string) => username[0]!.toUpperCase() + username.slice(1);

export const b64 = (s: string) => Buffer.from(s).toString('base64');

export interface Answer<T> {
  status: number;
  json: T;
}

export interface Service {
  root: string;
  db: Db;
  /** The object createApp was given: a test may change a setting for a moment. */
  config: Config;
  app: ReturnType<typeof createApp>['app'];
  /** Session tokens by name, `admin` and each person among them. */
  tokens: Record<string, string>;
  /** A JSON request as `who` (a key of tokens), or without a session for null. */
  call<T = unknown>(who: string | null, method: string, path: string, body?: unknown): Promise<Answer<T>>;
  /** Like call, and throws unless the answer is below 300; answers the JSON. */
  ok<T = unknown>(who: string | null, method: string, path: string, body?: unknown): Promise<T>;
  /** POST /login, as it answers; keeps no token. */
  login(username: string, password: string, device?: string): Promise<Answer<{ token: string }>>;
  /** An empty bare repo in the service's folder, its branch main. */
  newRemote(name: string): Promise<string>;
  /** A repo of `who`'s on a new remote, verified, as the root of a new vault of theirs. */
  vaultWithRepo(
    who: string,
    name: string,
  ): Promise<{ remote: string; repo: RepoInfo; vault: VaultInfo; mount: number }>;
  /** Saves a mount's unsaved changes: one commit on the branch. */
  save(who: string, mountId: number): Promise<SaveResponse>;
  /** The blob sha of a file in a mount's tree. */
  sha(who: string, mountId: number, path: string): Promise<string>;
}

/**
 * Starts a service before the tests of the describe block it is called in,
 * logs the admin in, registers `people`, and removes it all after them. The
 * object is filled in when the block starts: read its fields inside tests and
 * hooks only.
 */
export function useService(options: { people?: string[]; config?: Partial<Config> } = {}): Service {
  const s = {} as Service;
  beforeAll(async () => Object.assign(s, await startService(options)));
  afterAll(async () => {
    s.db.close();
    await rm(s.root, { recursive: true, force: true });
  });
  return s;
}

async function startService(options: { people?: string[]; config?: Partial<Config> }): Promise<Service> {
  const root = await mkdtemp(join(tmpdir(), 'vault-colab-test-'));
  const config: Config = {
    port: 0,
    dataDir: root,
    dbFile: join(root, 'db.sqlite'),
    clonesDir: join(root, 'clones'),
    masterKey: Buffer.alloc(32, 7),
    publicHost: 'colab.example',
    publicUrl: 'https://colab.example',
    adminPassword: ADMIN_PASSWORD,
    allowLocalRemotes: true,
    fetchIntervalMs: 0,
    workBackupMs: 0,
    autosaveHour: null,
    backupDir: join(root, 'backup'),
    backupIntervalMs: 0,
    maxFileBytes: 25 * 1024 * 1024,
    rateLimits: { loginsPerMinute: 1000 },
    ...options.config,
  };
  const db = new Db(config.dbFile);
  await bootstrapAdmin(db, config);
  const app = createApp(db, config).app;
  const tokens: Record<string, string> = {};

  async function call<T = unknown>(who: string | null, method: string, path: string, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (who) headers.authorization = `Bearer ${tokens[who]}`;
    const res = await app.request(path, { method, headers, body: body === undefined ? null : JSON.stringify(body) });
    const text = await res.text();
    let json: unknown = text;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // A body that is not JSON stays text.
    }
    return { status: res.status, json: json as T };
  }

  async function ok<T = unknown>(who: string | null, method: string, path: string, body?: unknown): Promise<T> {
    const r = await call<T>(who, method, path, body);
    if (r.status >= 300) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(r.json)}`);
    return r.json;
  }

  const login = (username: string, password: string, device = 'test') =>
    call<{ token: string }>(null, 'POST', '/login', { username, password, device_name: device });

  /** Registers a person through an invite of the admin's and logs them in as the device `test`. */
  async function register(username: string) {
    const invite = await ok<{ token: string }>('admin', 'POST', '/invites');
    await ok(null, 'POST', '/register', {
      invite: invite.token,
      username,
      password: passwordOf(username),
      author_name: authorOf(username),
    });
    await session(username, passwordOf(username));
  }

  /** Logs in as the device `test` and keeps the token under the username. */
  async function session(username: string, password: string) {
    const r = await login(username, password);
    if (r.status !== 200) throw new Error(`login as ${username} -> ${r.status}`);
    tokens[username] = r.json.token;
  }

  async function newRemote(name: string) {
    const dir = join(root, `${name}.git`);
    await git(['init', '--quiet', '--bare', '--initial-branch=main', dir]);
    return dir;
  }

  async function vaultWithRepo(who: string, name: string) {
    const remote = await newRemote(`${who}-${name}`.toLowerCase());
    const repo = await ok<RepoInfo>(who, 'POST', '/repos', { url: remote, auth_kind: 'none' });
    await ok(who, 'POST', `/repos/${repo.id}/verify`);
    const vault = await ok<VaultInfo>(who, 'POST', '/vaults', { name });
    const withRoot = await ok<VaultInfo>(who, 'PUT', `/vaults/${vault.id}/root`, { repo_id: repo.id });
    return { remote, repo, vault: withRoot, mount: withRoot.mounts[0]!.id };
  }

  const save = (who: string, mountId: number) => ok<SaveResponse>(who, 'POST', `/mounts/${mountId}/save`);

  async function sha(who: string, mountId: number, path: string) {
    const tree = await ok<TreeResponse>(who, 'GET', `/mounts/${mountId}/tree`);
    const f = tree.files.find((x) => x.path === path);
    if (!f) throw new Error(`${path} not in mount ${mountId}`);
    return f.sha;
  }

  await session('admin', ADMIN_PASSWORD);
  const service: Service = {
    root,
    db,
    config,
    app,
    tokens,
    call,
    ok,
    login,
    newRemote,
    vaultWithRepo,
    save,
    sha,
  };
  for (const person of options.people ?? []) await register(person);
  return service;
}
