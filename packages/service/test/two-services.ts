import { mkdir } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { type ServerType, serve } from '@hono/node-server';
import { EVENTS_PATH, LIVE_PATH } from '@vault-colab/shared';
import { bootstrapAdmin, createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { Db } from '../src/db.ts';
import { EventServer } from '../src/events.ts';
import { git } from '../src/git/exec.ts';
import { LiveServer } from '../src/live.ts';
import { routeUpgrades } from '../src/upgrades.ts';

// Federation tests: whole services, each on its own port in this process,
// with live editing and events, as main.ts runs them. Peering and every
// request between them go over real HTTP.

export interface TestService {
  name: string;
  url: string;
  db: Db;
  config: Config;
  app: ReturnType<typeof createApp>;
  /** A request as `token`'s user; null for none. */
  call(token: string | null, method: string, path: string, body?: unknown): Promise<Response>;
  /** Like call, and throws unless the answer is 2xx; answers the JSON. */
  ok<T = unknown>(token: string | null, method: string, path: string, body?: unknown): Promise<T>;
  /** The admin's session token. */
  admin: string;
  /** Registers a user through an invite and logs them in: their session token. */
  user(username: string): Promise<string>;
  close(): Promise<void>;
}

export async function startService(root: string, name: string, extra: Partial<Config> = {}): Promise<TestService> {
  const dataDir = join(root, name);
  await mkdir(dataDir, { recursive: true });
  let app: ReturnType<typeof createApp> | undefined;
  const server = await new Promise<ServerType>((resolve) => {
    const s = serve({ fetch: (req) => app!.app.fetch(req), port: 0, hostname: '127.0.0.1' }, () => resolve(s));
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const config: Config = {
    port: 0,
    dataDir,
    dbFile: join(dataDir, 'db.sqlite'),
    clonesDir: join(dataDir, 'clones'),
    masterKey: Buffer.alloc(32, name.length),
    publicHost: 'colab.example',
    serverName: name,
    publicUrl: url,
    adminPassword: 'admin-password-123',
    allowLocalRemotes: true,
    fetchIntervalMs: 0,
    workBackupMs: 0,
    autosaveHour: null,
    backupDir: join(dataDir, 'backup'),
    backupIntervalMs: 0,
    maxFileBytes: 25 * 1024 * 1024,
    rateLimits: { loginsPerMinute: 1000 },
    ...extra,
  };
  const db = new Db(config.dbFile);
  await bootstrapAdmin(db, config);
  app = createApp(db, config);
  const live = new LiveServer(db, app.live, { debounceMs: 200, maxDebounceMs: 2000 });
  const events = new EventServer(db, app.repos, app.live.onAccessChange);
  routeUpgrades(server, { [LIVE_PATH]: live.upgrade, [EVENTS_PATH]: events.upgrade });

  const call = (token: string | null, method: string, path: string, body?: unknown) =>
    Promise.resolve(
      app!.app.request(path, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  const ok = async <T>(token: string | null, method: string, path: string, body?: unknown): Promise<T> => {
    const res = await call(token, method, path, body);
    const text = await res.text();
    if (!res.ok) throw new Error(`${name}: ${method} ${path}: ${res.status} ${text}`);
    return (text ? JSON.parse(text) : null) as T;
  };
  const login = async (username: string, password: string) =>
    (await ok<{ token: string }>(null, 'POST', '/login', { username, password, device_name: 'test' })).token;
  const admin = await login('admin', 'admin-password-123');

  return {
    name,
    url,
    db,
    config,
    app,
    call,
    ok,
    admin,
    async user(username) {
      const { token: invite } = await ok<{ token: string }>(admin, 'POST', '/invites');
      await ok(null, 'POST', '/register', {
        invite,
        username,
        password: `${username}-password`,
        author_name: username[0]!.toUpperCase() + username.slice(1),
        author_email: `${username}@${name}.example`,
      });
      return login(username, `${username}-password`);
    },
    async close() {
      await live.close();
      events.close();
      await new Promise((resolve) => {
        server.close(resolve);
        if ('closeAllConnections' in server) server.closeAllConnections();
      });
      db.close();
    },
  };
}

/** Peers `b` with `a`: a's admin invites, b's redeems. */
export async function peer(a: TestService, b: TestService): Promise<void> {
  const invite = await a.ok<{ url: string; code: string }>(a.admin, 'POST', '/admin/peers/invites');
  await b.ok(b.admin, 'POST', '/admin/peers', { url: invite.url, code: invite.code });
}

/** A bare repo for a service to connect, with its branch `main`. */
export async function newRemote(root: string, name: string): Promise<string> {
  const dir = join(root, `${name}.git`);
  await git(['init', '--quiet', '--bare', '--initial-branch=main', dir]);
  return dir;
}

/** Connects a repo as the root of a new vault of `token`'s user: the repo id and the root mount id. */
export async function rootVault(
  s: TestService,
  token: string,
  remote: string,
  vaultName: string,
): Promise<{ repoId: number; vaultId: number; mountId: number }> {
  const repo = await s.ok<{ id: number }>(token, 'POST', '/repos', { url: remote, auth_kind: 'none' });
  await s.ok(token, 'POST', `/repos/${repo.id}/verify`);
  const vault = await s.ok<{ id: number }>(token, 'POST', '/vaults', { name: vaultName });
  const withRoot = await s.ok<{ mounts: { id: number }[] }>(token, 'PUT', `/vaults/${vault.id}/root`, {
    repo_id: repo.id,
  });
  return { repoId: repo.id, vaultId: vault.id, mountId: withRoot.mounts[0]!.id };
}

export const b64 = (text: string) => Buffer.from(text).toString('base64');

export const until = async (check: () => boolean | Promise<boolean>, ms = 5000) => {
  for (let i = 0; i < ms / 20; i++) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return check();
};
