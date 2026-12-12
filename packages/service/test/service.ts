import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ServerType, serve } from '@hono/node-server';
import {
  EVENTS_PATH,
  LIVE_PATH,
  type RepoInfo,
  type SaveResponse,
  type TreeResponse,
  type VaultInfo,
} from '@vault-colab/shared';
import { afterAll, beforeAll } from 'vitest';
import { bootstrapAdmin, createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { Db } from '../src/db.ts';
import { type EventOptions, EventServer } from '../src/events.ts';
import { git } from '../src/git/exec.ts';
import { type LiveOptions, LiveServer } from '../src/live.ts';
import { routeUpgrades, type UpgradeHandler } from '../src/upgrades.ts';

// One service in this process, with its own folder, database and people, for
// one describe block (useService) or one test (startService), so nothing
// depends on what another block or test did. Its requests go to the Hono app
// directly; a service started with `serve` listens on a port instead, with
// live editing and events as main.ts runs them, and its requests go over
// HTTP.

export const ADMIN_PASSWORD = 'admin-password-123';

/**
 * Removes a service's folder once it stopped. A fetch it had begun may still
 * write into a clone for a moment, so a folder that is not empty is tried again.
 */
export const removeRoot = (root: string) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

/** The password a person of the fixture registers with. */
export const passwordOf = (username: string) => `${username}-password`;

/** A person's author name: the username with a capital letter. */
const authorOf = (username: string) => username[0]!.toUpperCase() + username.slice(1);

export const b64 = (s: string) => Buffer.from(s).toString('base64');

/** Polls `check` every 20 ms until it holds, for at most `ms`; answers its last result. */
export async function until(check: () => boolean | Promise<boolean>, ms = 5000): Promise<boolean> {
  for (let i = 0; i < ms / 20; i++) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return check();
}

/** The sha Git gives a file's content. */
export const gitSha = (data: Uint8Array) =>
  createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');

/** A piece of a large file as a device sends it, to a service that listens. */
export const sendPiece = (
  s: Service,
  who: string,
  mount: number,
  o: { sha: string; size: number; offset: number },
  body: BodyInit | null,
) =>
  fetch(`${s.url}/mounts/${mount}/blobs/${o.sha}?size=${o.size}&offset=${o.offset}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${s.tokens[who]}`, 'content-type': 'application/octet-stream' },
    body,
    duplex: 'half',
  } as RequestInit);

export interface Answer<T> {
  status: number;
  json: T;
}

export interface ServiceOptions {
  /** People registered through invites and logged in as the device `test`, their tokens under their names. */
  people?: string[];
  config?: Partial<Config>;
  /**
   * Listen on a port of 127.0.0.1, with the live documents on /live and the
   * events on /events where their options are given. The service's URL is
   * then its public URL, as peers need.
   */
  serve?: { live?: LiveOptions; events?: EventOptions };
}

export interface Service {
  root: string;
  db: Db;
  /** The object createApp was given: a test may change a setting for a moment. */
  config: Config;
  /** What createApp answered: the Hono app, the repo manager, the live backend and the automatic saves. */
  parts: ReturnType<typeof createApp>;
  app: ReturnType<typeof createApp>['app'];
  /** Where the service answers: its port with `serve`, else its public URL. */
  url: string;
  /** The live documents' server, with `serve.live`. */
  live?: LiveServer;
  /** The events' server, with `serve.events`. */
  events?: EventServer;
  /** Session tokens by name, `admin` and each person among them. */
  tokens: Record<string, string>;
  /** A JSON request as `who` (a key of tokens), or without a session for null. */
  call<T = unknown>(who: string | null, method: string, path: string, body?: unknown): Promise<Answer<T>>;
  /** Like call, and throws unless the answer is below 300; answers the JSON. */
  ok<T = unknown>(who: string | null, method: string, path: string, body?: unknown): Promise<T>;
  /** POST /login, as it answers; keeps no token. */
  login(username: string, password: string, device?: string): Promise<Answer<{ token: string }>>;
  /** Logs `username` in as `device` and keeps the token under `as`, by default the username. */
  session(username: string, password: string, device?: string, as?: string): Promise<string>;
  /** Registers a person through an invite of the admin's and logs them in, as `people` does. */
  register(username: string): Promise<void>;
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
  /** Stops the servers, closes the database and removes the folder. */
  close(): Promise<void>;
}

/**
 * Starts a service before the tests of the describe block (or file) it is
 * called in, and closes it after them. The object is filled in when the
 * block starts: read its fields inside tests and hooks only.
 */
export function useService(options: ServiceOptions = {}): Service {
  const s = {} as Service;
  beforeAll(async () => Object.assign(s, await startService(options)));
  afterAll(() => s.close?.());
  return s;
}

/** Starts a service; the caller closes it. */
export async function startService(options: ServiceOptions = {}): Promise<Service> {
  const root = await mkdtemp(join(tmpdir(), 'vault-colab-test-'));
  let parts: ReturnType<typeof createApp> | undefined;
  let server: ServerType | undefined;
  let url = 'https://colab.example';
  if (options.serve) {
    server = await new Promise<ServerType>((resolve) => {
      const s = serve({ fetch: (req) => parts!.app.fetch(req), port: 0, hostname: '127.0.0.1' }, () => resolve(s));
    });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  const config: Config = {
    port: 0,
    dataDir: root,
    dbFile: join(root, 'db.sqlite'),
    clonesDir: join(root, 'clones'),
    masterKey: Buffer.alloc(32, 7),
    publicHost: 'colab.example',
    publicUrl: url,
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
  parts = createApp(db, config);
  const { app } = parts;

  let live: LiveServer | undefined;
  let events: EventServer | undefined;
  if (server) {
    const routes: Record<string, UpgradeHandler> = {};
    if (options.serve?.live) {
      live = new LiveServer(db, parts.live, options.serve.live);
      routes[LIVE_PATH] = live.upgrade;
    }
    if (options.serve?.events) {
      events = new EventServer(db, parts.repos, parts.live.onAccessChange, options.serve.events);
      routes[EVENTS_PATH] = events.upgrade;
    }
    routeUpgrades(server, routes);
  }

  const tokens: Record<string, string> = {};

  async function call<T = unknown>(who: string | null, method: string, path: string, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (who) headers.authorization = `Bearer ${tokens[who]}`;
    const init = { method, headers, body: body === undefined ? null : JSON.stringify(body) };
    const res = server ? await fetch(`${url}${path}`, init) : await app.request(path, init);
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

  async function session(username: string, password: string, device = 'test', as = username) {
    const r = await login(username, password, device);
    if (r.status !== 200) throw new Error(`login as ${username} -> ${r.status}`);
    tokens[as] = r.json.token;
    return r.json.token;
  }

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

  async function close() {
    await live?.close();
    events?.close();
    if (server) {
      const s = server;
      await new Promise((resolve) => {
        s.close(resolve);
        if ('closeAllConnections' in s) s.closeAllConnections();
      });
    }
    db.close();
    await removeRoot(root);
  }

  await session('admin', ADMIN_PASSWORD);
  for (const person of options.people ?? []) await register(person);
  return {
    root,
    db,
    config,
    parts,
    app,
    url,
    live,
    events,
    tokens,
    call,
    ok,
    login,
    session,
    register,
    newRemote,
    vaultWithRepo,
    save,
    sha,
    close,
  };
}

/**
 * A service as the federation tests run one: on a port of its own, with live
 * editing and events, known to its peers by `name`, and with a public host of
 * its own, so its people's author emails tell the services apart.
 */
export function federated(name: string, people: string[] = []): ServiceOptions {
  return {
    people,
    config: { serverName: name, publicHost: `${name}.example` },
    serve: { live: { debounceMs: 200, maxDebounceMs: 2000 }, events: {} },
  };
}

/** Peers `b` with `a`: a's admin invites, b's redeems. */
export async function peer(a: Service, b: Service): Promise<void> {
  const invite = await a.ok<{ url: string; code: string }>('admin', 'POST', '/admin/peers/invites');
  await b.ok('admin', 'POST', '/admin/peers', { url: invite.url, code: invite.code });
}
