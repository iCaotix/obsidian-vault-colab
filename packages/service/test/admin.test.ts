import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SetupLinkInfo, SetupResponse } from '@vault-colab/shared';
import jsqr from 'jsqr';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrapAdmin, createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { Db, MIGRATIONS } from '../src/db.ts';
import { git } from '../src/git/exec.ts';
import { qrCode } from '../src/setup.ts';
import { cgroupMemory } from '../src/status.ts';

// jsqr is CommonJS, with the decoder on module.exports and as its `default`.
const jsQR = jsqr.default;

// The admin page's accounts (design doc: Accounts): accounts the admin
// creates, and the setup links that log their devices in.

let root: string;
let db: Db;
let config: Config;
let app: ReturnType<typeof createApp>['app'];
const tokens: Record<string, string> = {};
/** Every setup code handed out, to make sure none reaches the audit log. */
const codes: string[] = [];

async function call<T = unknown>(who: string | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (who) headers.authorization = `Bearer ${tokens[who]}`;
  const res = await app.request(path, { method, headers, body: body === undefined ? null : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as T };
}

async function ok<T = unknown>(who: string | null, method: string, path: string, body?: unknown): Promise<T> {
  const r = await call<T>(who, method, path, body);
  if (r.status >= 300) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
}

async function login(username: string, password: string) {
  return call<{ token: string }>(null, 'POST', '/login', { username, password, device_name: 'test' });
}

async function setup(code: string, device = 'phone') {
  codes.push(code);
  return call<SetupResponse>(null, 'POST', '/setup', { code, device_name: device });
}

/** The QR code as pixels, four per module and a quiet zone of four modules, read back by a decoder. */
function decodeQr(qr: { size: number; path: string }): string | null {
  const dark = Array.from({ length: qr.size }, () => new Array<boolean>(qr.size).fill(false));
  for (const m of qr.path.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
    const [col, row, run] = [Number(m[1]), Number(m[2]), Number(m[3])];
    for (let i = 0; i < run; i++) dark[row]![col + i] = true;
  }
  const scale = 4;
  const side = (qr.size + 8) * scale;
  const pixels = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const row = Math.floor(y / scale) - 4;
      const col = Math.floor(x / scale) - 4;
      if (dark[row]?.[col]) pixels.fill(0, (y * side + x) * 4, (y * side + x) * 4 + 3);
    }
  }
  return jsQR(pixels, side, side)?.data ?? null;
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-colab-admin-'));
  config = {
    port: 0,
    dataDir: root,
    dbFile: join(root, 'db.sqlite'),
    clonesDir: join(root, 'clones'),
    masterKey: Buffer.alloc(32, 9),
    publicHost: 'colab.example',
    publicUrl: 'https://colab.example',
    adminPassword: 'admin-password-123',
    allowLocalRemotes: true,
    fetchIntervalMs: 0,
    workBackupMs: 0,
    autosaveHour: null,
    backupDir: join(root, 'backup'),
    backupIntervalMs: 0,
    maxFileBytes: 25 * 1024 * 1024,
    rateLimits: { loginsPerMinute: 1000 },
  };
  db = new Db(config.dbFile);
  await bootstrapAdmin(db, config);
  app = createApp(db, config).app;
  tokens.admin = (await login('admin', 'admin-password-123')).json.token;
});

afterAll(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

describe('the admin routes', () => {
  it('refuse everyone but the admin, on every route under /admin and on invites', async () => {
    const invite = await ok<{ token: string }>('admin', 'POST', '/invites');
    await ok(null, 'POST', '/register', {
      invite: invite.token,
      username: 'nadia',
      password: 'nadia-password',
      author_name: 'Nadia',
    });
    tokens.nadia = (await login('nadia', 'nadia-password')).json.token;
    // The admin page's own files are served to anyone; everything else under /admin is the admin's.
    const page = (path: string) => ['/admin', '/admin/'].includes(path) || /^\/admin\/[\w-]+\.(js|css)$/.test(path);
    const guarded = app.routes
      .filter((r) => r.method !== 'ALL' && (r.path.startsWith('/admin') || r.path.startsWith('/invites')))
      .filter((r) => !page(r.path));
    expect(guarded.length).toBeGreaterThan(20);
    for (const route of guarded) {
      const path = route.path.replace(/:\w+/g, '1');
      const r = await call('nadia', route.method, path, route.method === 'GET' ? undefined : {});
      expect(r.status, `${route.method} ${route.path}`).toBe(403);
    }
  });
});

describe('accounts the admin creates', () => {
  let anna: SetupLinkInfo;

  it('have no password, and a setup link that names their first vault', async () => {
    anna = await ok<SetupLinkInfo>('admin', 'POST', '/admin/users', {
      username: 'anna',
      author_name: 'Anna Example',
      vault: 'Travel',
    });
    expect(anna).toMatchObject({ username: 'anna', author_name: 'Anna Example', vault: 'Travel' });
    expect(anna.service_url).toBe('https://colab.example');
    expect(anna.link).toBe(`obsidian://vault-colab-setup?service=https%3A%2F%2Fcolab.example&code=${anna.code}`);
    expect(decodeQr(anna.qr)).toBe(anna.link);

    for (const password of ['', 'anything-at-all']) expect((await login('anna', password)).status).toBe(401);
    const users = await ok<{ username: string; has_password: number; author_email: string }[]>(
      'admin',
      'GET',
      '/admin/users',
    );
    expect(users.find((u) => u.username === 'anna')).toMatchObject({
      has_password: 0,
      author_email: 'anna@users.noreply.colab.example',
    });
    expect(users.find((u) => u.username === 'admin')?.has_password).toBe(1);
  });

  it('log one device in per link, which then takes the vault the link names', async () => {
    const r = await setup(anna.code, 'Anna’s phone');
    expect(r.status).toBe(200);
    tokens.anna = r.json.token;
    expect(r.json.user.username).toBe('anna');
    const me = await ok<{ vaults: { id: number; name: string }[] }>('anna', 'GET', '/me');
    expect(me.vaults).toEqual([expect.objectContaining({ id: r.json.vault_id, name: 'Travel' })]);

    expect((await setup(anna.code, 'someone else')).status).toBe(403);
    const links = await ok<Record<string, unknown>[]>('admin', 'GET', '/admin/setup-links');
    expect(links[0]).toMatchObject({ username: 'anna', vault: 'Travel', used_device: 'Anna’s phone' });
    expect(JSON.stringify(links)).not.toContain(anna.code);
    expect(JSON.stringify(links)).not.toMatch(/hash/);
  });

  it('are for the admin only, and take a username once, in any letter case', async () => {
    expect((await call('anna', 'POST', '/admin/users', { username: 'bob', author_name: 'Bob' })).status).toBe(403);
    expect((await call('anna', 'GET', '/admin/setup-links')).status).toBe(403);
    expect((await call('admin', 'POST', '/admin/users', { username: 'ANNA', author_name: 'A' })).status).toBe(409);
    expect((await call('admin', 'POST', '/admin/users', { username: 'x', author_name: 'X' })).status).toBe(400);
  });

  it('get more setup links, for a vault of their own only, while they are enabled', async () => {
    const vaultId = (await ok<{ vaults: { id: number }[] }>('anna', 'GET', '/me')).vaults[0]!.id;
    const bob = await ok<SetupLinkInfo>('admin', 'POST', '/admin/users', { username: 'bob', author_name: 'Bob' });
    expect(bob.vault).toBeNull();
    const bobId = (await ok<{ id: number; username: string }[]>('admin', 'GET', '/admin/users')).find(
      (u) => u.username === 'bob',
    )!.id;

    expect((await call('admin', 'POST', `/admin/users/${bobId}/setup-links`, { vault_id: vaultId })).status).toBe(404);
    const second = await ok<SetupLinkInfo>('admin', 'POST', `/admin/users/${bobId}/setup-links`);
    expect(second.code).not.toBe(bob.code);
    const desk = await setup(second.code, 'Bob’s desk');
    expect(desk.json.vault_id).toBeNull();

    await ok('admin', 'POST', `/admin/users/${bobId}/disable`);
    expect((await call('admin', 'POST', `/admin/users/${bobId}/setup-links`)).status).toBe(409);
    // A link made before the account was disabled does not work while it is.
    expect((await setup(bob.code)).status).toBe(403);
    await ok('admin', 'POST', `/admin/users/${bobId}/enable`);
    expect((await setup(bob.code)).status).toBe(200);
  });

  it('refuse a link that expired, and one the admin revoked; a used one stays', async () => {
    const annaId = (await ok<{ id: number; username: string }[]>('admin', 'GET', '/admin/users')).find(
      (u) => u.username === 'anna',
    )!.id;
    const expired = await ok<SetupLinkInfo>('admin', 'POST', `/admin/users/${annaId}/setup-links`);
    db.run('UPDATE setup_codes SET expires_at = ? WHERE id = ?', '2000-01-01T00:00:00.000Z', expired.id);
    expect((await setup(expired.code)).status).toBe(403);

    const revoked = await ok<SetupLinkInfo>('admin', 'POST', `/admin/users/${annaId}/setup-links`);
    await ok('admin', 'DELETE', `/admin/setup-links/${revoked.id}`);
    expect((await setup(revoked.code)).status).toBe(403);
    expect((await call('admin', 'DELETE', `/admin/setup-links/${anna.id}`)).status).toBe(404);
  });
});

describe('resetting a login', () => {
  it('ends every session, clears the password and stops open links, then hands out a new link', async () => {
    const invite = await ok<{ token: string }>('admin', 'POST', '/invites');
    await ok(null, 'POST', '/register', {
      invite: invite.token,
      username: 'carla',
      password: 'carla-password',
      author_name: 'Carla',
    });
    tokens.carla = (await login('carla', 'carla-password')).json.token;
    const carlaId = (await ok<{ id: number; username: string }[]>('admin', 'GET', '/admin/users')).find(
      (u) => u.username === 'carla',
    )!.id;
    const open = await ok<SetupLinkInfo>('admin', 'POST', `/admin/users/${carlaId}/setup-links`);

    const fresh = await ok<SetupLinkInfo>('admin', 'POST', `/admin/users/${carlaId}/setup-links`, { reset: true });
    expect((await call('carla', 'GET', '/me')).status).toBe(401);
    expect((await login('carla', 'carla-password')).status).toBe(401);
    expect((await setup(open.code)).status).toBe(403);
    expect((await setup(fresh.code)).status).toBe(200);
  });

  it('is not for the admin’s own account, nor for an unknown one', async () => {
    const adminId = (await ok<{ id: number; username: string }[]>('admin', 'GET', '/admin/users')).find(
      (u) => u.username === 'admin',
    )!.id;
    expect((await call('admin', 'POST', `/admin/users/${adminId}/setup-links`, { reset: true })).status).toBe(409);
    expect((await call('admin', 'GET', '/me')).status).toBe(200);
    expect((await call('admin', 'POST', '/admin/users/999999/setup-links')).status).toBe(404);
  });
});

describe('the setup endpoint', () => {
  it('is rate limited per client address, like logging in', async () => {
    const limited = createApp(db, { ...config, rateLimits: { loginsPerMinute: 2 } }).app;
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await limited.request('/setup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: 'not-a-real-code-at-all', device_name: 'x' }),
      });
      statuses.push(res.status);
    }
    expect(statuses).toEqual([403, 403, 429]);
  });
});

describe('QR codes', () => {
  it('read back as the text they were made from, at the length of a long service URL too', () => {
    const long = `obsidian://vault-colab-setup?service=${encodeURIComponent(`https://${'notes.'.repeat(30)}example.org:8443`)}&code=${'A'.repeat(32)}`;
    for (const text of ['obsidian://vault-colab-setup?service=x&code=y', long]) {
      expect(decodeQr(qrCode(text))).toBe(text);
    }
  });
});

describe('status', () => {
  it('keeps the plugin version each device reports, and nothing that is not a version', async () => {
    const r = await login('admin', 'admin-password-123');
    const report = (version: string) =>
      app.request('/me', { headers: { authorization: `Bearer ${r.json.token}`, 'x-vault-colab-version': version } });
    await report('0.5.0');
    await report('<b>not a version</b>');
    const sessions = await ok<{ client_version: string | null; current: boolean }[]>('admin', 'GET', '/admin/sessions');
    expect(sessions.map((s) => s.client_version)).toContain('0.5.0');
    expect(JSON.stringify(sessions)).not.toContain('not a version');
  });

  it('shows how the service and each repo are doing, to the admin only', async () => {
    const remote = join(root, 'status.git');
    await git(['init', '--quiet', '--bare', '--initial-branch=main', remote]);
    const repo = await ok<{ id: number }>('admin', 'POST', '/repos', {
      url: remote,
      branch: 'main',
      auth_kind: 'none',
    });
    await ok('admin', 'POST', `/repos/${repo.id}/verify`);

    expect((await call('anna', 'GET', '/admin/status')).status).toBe(403);
    const status = await ok<{
      service: Record<string, unknown> & { memory: { rss: number; container: unknown } };
      repos: Record<string, unknown>[];
    }>('admin', 'GET', '/admin/status');
    expect(status.service).toMatchObject({
      url: 'https://colab.example',
      schema_version: MIGRATIONS.length,
      node: process.version,
      connections: null,
      snapshot: null,
    });
    expect(status.service.memory.rss).toBeGreaterThan(0);
    expect(status.repos.find((r) => r.id === repo.id)).toMatchObject({
      state: 'ok',
      unsaved: 0,
      last_fetch_at: expect.any(String),
      autosave_failed_at: null,
    });
    expect(JSON.stringify(status)).not.toMatch(/secret|public_key|token/);
  });

  it('reads the container memory from cgroup v2 or v1, and no limit as none', async () => {
    const v2 = join(root, 'cgroup2');
    await mkdir(v2);
    await writeFile(join(v2, 'memory.max'), '268435456\n');
    await writeFile(join(v2, 'memory.current'), '73400320\n');
    expect(await cgroupMemory(v2)).toEqual({ limit: 268435456, current: 73400320 });
    await writeFile(join(v2, 'memory.max'), 'max\n');
    expect((await cgroupMemory(v2)).limit).toBeNull();

    const v1 = join(root, 'cgroup1');
    await mkdir(join(v1, 'memory'), { recursive: true });
    await writeFile(join(v1, 'memory', 'memory.limit_in_bytes'), '9223372036854771712\n');
    await writeFile(join(v1, 'memory', 'memory.usage_in_bytes'), '1000\n');
    expect(await cgroupMemory(v1)).toEqual({ limit: null, current: 1000 });
    expect(await cgroupMemory(join(root, 'nowhere'))).toEqual({ limit: null, current: null });
  });
});

describe('audit log', () => {
  type Entry = { id: number; actor: string | null; action: string; target: string | null; detail: string | null };

  it('records accounts, logins and repos, for the admin only, without secrets', async () => {
    expect((await call('anna', 'GET', '/admin/audit')).status).toBe(403);
    await login('nobody-here', 'some-password');
    const entries = await ok<Entry[]>('admin', 'GET', '/admin/audit');
    const has = (e: Partial<Entry>) => expect(entries).toContainEqual(expect.objectContaining(e));
    has({ actor: 'admin', action: 'account.created', target: 'anna', detail: 'first vault Travel' });
    has({ actor: 'anna', action: 'login.setup_link', target: 'Anna’s phone' });
    has({ actor: 'admin', action: 'login.reset', target: 'carla' });
    has({ actor: 'carla', action: 'account.registered', target: 'carla' });
    has({ actor: null, action: 'login.failed', target: 'carla', detail: 'wrong password' });
    has({ actor: null, action: 'login.failed', target: null, detail: 'unknown username' });
    has({ actor: 'admin', action: 'account.disabled', target: 'bob' });
    has({ actor: 'admin', action: 'setup_link.revoked', target: 'anna' });
    has({ actor: 'admin', action: 'repo.connected', detail: 'branch main, none' });
    has({ actor: 'admin', action: 'repo.verified', detail: 'ok' });

    const text = JSON.stringify(entries);
    for (const code of codes) expect(text).not.toContain(code);
    expect(text).not.toMatch(/password-1|nobody-here|admin-password/);
    expect(entries.map((e) => e.id)).toEqual([...entries.map((e) => e.id)].sort((a, b) => b - a));
  });

  it('pages back by id, and refuses a bad one', async () => {
    const newest = await ok<Entry[]>('admin', 'GET', '/admin/audit');
    const older = await ok<Entry[]>('admin', 'GET', `/admin/audit?before=${newest[2]!.id}`);
    expect(older[0]!.id).toBe(newest[3]!.id);
    expect((await call('admin', 'GET', '/admin/audit?before=x')).status).toBe(400);
  });

  it('forgets entries older than a year', async () => {
    db.run("INSERT INTO audit_log (at, actor, action) VALUES ('2000-01-01T00:00:00.000Z', 'admin', 'old.entry')");
    // A new service process prunes at its first entry.
    const fresh = createApp(db, config).app;
    await fresh.request('/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'wrong', device_name: 'x' }),
    });
    expect(db.get("SELECT 1 AS x FROM audit_log WHERE action = 'old.entry'")).toBeUndefined();
  });
});

describe('vaults and repos from the admin page', () => {
  type Me = {
    vaults: { id: number; name: string; mounts: { id: number; kind: string; repo_id: number | null }[] }[];
    repos: { id: number; owners: string[] }[];
  };
  const userId = async (name: string) =>
    (await ok<{ id: number; username: string }[]>('admin', 'GET', '/admin/users')).find((u) => u.username === name)!.id;

  it('creates, renames and deletes a user’s vault, only an empty one', async () => {
    const anna = await userId('anna');
    expect((await call('anna', 'POST', `/admin/users/${anna}/vaults`, { name: 'Work' })).status).toBe(403);
    const work = await ok<{ id: number }>('admin', 'POST', `/admin/users/${anna}/vaults`, { name: 'Work' });
    expect((await call('admin', 'POST', `/admin/users/${anna}/vaults`, { name: 'Work' })).status).toBe(409);
    expect((await call('admin', 'PATCH', `/admin/vaults/${work.id}`, { name: 'Travel' })).status).toBe(409);
    await ok('admin', 'PATCH', `/admin/vaults/${work.id}`, { name: 'Job' });
    const me = await ok<Me>('anna', 'GET', '/me');
    expect(me.vaults.map((v) => v.name)).toEqual(['Job', 'Travel']);
    await ok('admin', 'DELETE', `/admin/vaults/${work.id}`);
    expect((await ok<Me>('anna', 'GET', '/me')).vaults.map((v) => v.name)).toEqual(['Travel']);
    expect((await call('admin', 'DELETE', '/admin/vaults/999999')).status).toBe(404);
  });

  it('sets a repo the admin connected as a user’s vault repo, making the user an owner, who keeps it alone', async () => {
    const remote = join(root, 'anna-travel.git');
    await git(['init', '--quiet', '--bare', '--initial-branch=main', remote]);
    const repo = await ok<{ id: number }>('admin', 'POST', '/repos', { url: remote, auth_kind: 'none' });
    await ok('admin', 'POST', `/repos/${repo.id}/verify`);
    const travel = (await ok<Me>('anna', 'GET', '/me')).vaults.find((v) => v.name === 'Travel')!;

    await ok('admin', 'PUT', `/admin/vaults/${travel.id}/root`, { repo_id: repo.id });
    let me = await ok<Me>('anna', 'GET', '/me');
    expect(me.repos.find((r) => r.id === repo.id)?.owners).toEqual(['admin', 'anna']);
    const rootMount = me.vaults.find((v) => v.id === travel.id)!.mounts.find((m) => m.kind === 'root')!;
    expect(rootMount.repo_id).toBe(repo.id);

    // A vault with a repo is the user's to delete.
    expect((await call('admin', 'DELETE', `/admin/vaults/${travel.id}`)).status).toBe(409);

    // The admin leaves the repo; Anna syncs it alone.
    await ok('admin', 'DELETE', `/repos/${repo.id}/owners/admin`);
    me = await ok<Me>('anna', 'GET', '/me');
    expect(me.repos.find((r) => r.id === repo.id)?.owners).toEqual(['anna']);
    expect((await call('anna', 'GET', `/mounts/${rootMount.id}/tree`)).status).toBe(200);

    const entries = await ok<{ action: string; target: string; detail: string }[]>('admin', 'GET', '/admin/audit');
    expect(entries).toContainEqual(
      expect.objectContaining({ action: 'repo.owner_added', target: remote, detail: 'anna' }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({ action: 'vault.repo_set', target: 'Travel', detail: `of anna: ${remote}` }),
    );
  });

  it('takes only a repo the admin owns, and clears a vault’s repo', async () => {
    const remote = join(root, 'annas-own.git');
    await git(['init', '--quiet', '--bare', '--initial-branch=main', remote]);
    const own = await ok<{ id: number }>('anna', 'POST', '/repos', { url: remote, auth_kind: 'none' });
    const travel = (await ok<Me>('anna', 'GET', '/me')).vaults.find((v) => v.name === 'Travel')!;
    expect((await call('admin', 'PUT', `/admin/vaults/${travel.id}/root`, { repo_id: own.id })).status).toBe(404);

    await ok('admin', 'PUT', `/admin/vaults/${travel.id}/root`, { repo_id: null });
    const after = (await ok<Me>('anna', 'GET', '/me')).vaults.find((v) => v.id === travel.id)!;
    expect(after.mounts).toEqual([]);
  });
});

describe('accounts, the smaller work', () => {
  const userId = async (name: string) =>
    (await ok<{ id: number; username: string }[]>('admin', 'GET', '/admin/users')).find((u) => u.username === name)!.id;

  it('changes author name, email and the admin role, never the admin’s own', async () => {
    const anna = await userId('anna');
    const changed = await ok<{ author_name: string; author_email: string; is_admin: boolean }>(
      'admin',
      'PATCH',
      `/admin/users/${anna}`,
      { author_name: 'Anna B. Example', author_email: 'anna@example.org', is_admin: true },
    );
    expect(changed).toMatchObject({ author_name: 'Anna B. Example', author_email: 'anna@example.org', is_admin: true });
    expect((await call('anna', 'GET', '/admin/users')).status).toBe(200);
    await ok('admin', 'PATCH', `/admin/users/${anna}`, { is_admin: false });
    expect((await call('anna', 'GET', '/admin/users')).status).toBe(403);

    const self = await userId('admin');
    expect((await call('admin', 'PATCH', `/admin/users/${self}`, { is_admin: false })).status).toBe(409);
    expect((await call('anna', 'PATCH', `/admin/users/${anna}`, { is_admin: true })).status).toBe(403);
    const entries = await ok<{ action: string; target: string; detail: string }[]>('admin', 'GET', '/admin/audit');
    expect(entries).toContainEqual(
      expect.objectContaining({ action: 'account.changed', target: 'anna', detail: 'no longer admin' }),
    );
  });

  it('lets an account without a password set its first one, and then asks for it', async () => {
    const first = { password: { current: '', new: 'anna-first-password' } };
    await ok('anna', 'PATCH', '/me', first);
    expect((await login('anna', 'anna-first-password')).status).toBe(200);
    expect((await call('anna', 'PATCH', '/me', { password: { current: '', new: 'another-password' } })).status).toBe(
      403,
    );
  });

  it('labels invites; the plugin’s, without a body, still works', async () => {
    await ok('admin', 'POST', '/invites', { label: 'for Erin' });
    await ok('admin', 'POST', '/invites');
    const invites = await ok<{ label: string | null }[]>('admin', 'GET', '/admin/invites');
    expect(invites.slice(0, 2).map((i) => i.label)).toEqual([null, 'for Erin']);
  });

  it('deletes only a disabled account that leaves nothing behind, and takes its vaults and ownerships', async () => {
    const remote = join(root, 'dora.git');
    await git(['init', '--quiet', '--bare', '--initial-branch=main', remote]);
    const repo = await ok<{ id: number }>('admin', 'POST', '/repos', { url: remote, auth_kind: 'none' });
    await ok('admin', 'POST', `/repos/${repo.id}/verify`);
    await ok<SetupLinkInfo>('admin', 'POST', '/admin/users', { username: 'dora', author_name: 'Dora', vault: 'Notes' });
    const dora = await userId('dora');
    const overview = await ok<{ vaults: { id: number; username: string }[] }>('admin', 'GET', '/admin/overview');
    const vault = overview.vaults.find((v) => v.username === 'dora')!;
    await ok('admin', 'PUT', `/admin/vaults/${vault.id}/root`, { repo_id: repo.id });

    expect((await call('admin', 'DELETE', `/admin/users/${dora}`)).status).toBe(409);
    await ok('admin', 'POST', `/admin/users/${dora}/disable`);
    expect((await call('anna', 'DELETE', `/admin/users/${dora}`)).status).toBe(403);
    await ok('admin', 'DELETE', `/admin/users/${dora}`);
    expect(await call('admin', 'GET', '/admin/users').then((r) => JSON.stringify(r.json))).not.toContain('"dora"');
    expect(db.get('SELECT 1 AS x FROM vaults WHERE id = ?', vault.id)).toBeUndefined();
    const owners = await ok<{ repos: { id: number; owners: string[] }[] }>('admin', 'GET', '/me');
    expect(owners.repos.find((r) => r.id === repo.id)?.owners).toEqual(['admin']);
    // The name is free again.
    await ok('admin', 'POST', '/admin/users', { username: 'dora', author_name: 'Another Dora' });
  });

  it('refuses the admin’s own account, an active one, and the only owner of a repo', async () => {
    expect((await call('admin', 'DELETE', `/admin/users/${await userId('admin')}`)).status).toBe(409);
    // Anna alone owns a repo she connected.
    const anna = await userId('anna');
    await ok('admin', 'POST', `/admin/users/${anna}/disable`);
    const r = await call<{ error: string }>('admin', 'DELETE', `/admin/users/${anna}`);
    expect([r.status, r.json.error]).toEqual([409, 'only_owner']);
    await ok('admin', 'POST', `/admin/users/${anna}/enable`);
  });

  it('never lets an invite work again once its account is deleted', async () => {
    const invite = await ok<{ token: string }>('admin', 'POST', '/invites', { label: 'for Erin' });
    const register = () =>
      call(null, 'POST', '/register', {
        invite: invite.token,
        username: 'erin',
        password: 'erin-password',
        author_name: 'E',
      });
    expect((await register()).status).toBe(201);
    const erin = await userId('erin');
    await ok('admin', 'POST', `/admin/users/${erin}/disable`);
    await ok('admin', 'DELETE', `/admin/users/${erin}`);
    expect((await register()).status).toBe(403);
    const listed = await ok<{ label: string; used_at: string | null }[]>('admin', 'GET', '/admin/invites');
    expect(listed.find((i) => i.label === 'for Erin' && i.used_at)).toBeDefined();
  });
});
