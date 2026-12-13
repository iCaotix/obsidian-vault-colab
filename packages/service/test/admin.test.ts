import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SetupLinkInfo, SetupResponse } from '@vault-colab/shared';
import jsqr from 'jsqr';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { MIGRATIONS } from '../src/db.ts';
import { qrCode } from '../src/setup.ts';
import { cgroupMemory } from '../src/status.ts';
import { ADMIN_PASSWORD, passwordOf, type Service, useService } from './service.ts';

// jsqr is CommonJS. The decoder is in module.exports and also in its `default`.
const jsQR = jsqr.default;

// The accounts on the admin page (design doc: Accounts): accounts that the
// admin makes, and the setup links that log their devices in. Each block has
// its own service.

type User = { id: number; username: string };

function setup(s: Service, code: string, device = 'phone') {
  return s.call<SetupResponse>(null, 'POST', '/setup', { code, device_name: device });
}

const userId = async (s: Service, name: string) =>
  (await s.ok<User[]>('admin', 'GET', '/admin/users')).find((u) => u.username === name)!.id;

/** An account that the admin makes. Its first device logs in through its link, and gets the token of `name`. */
async function created(s: Service, name: string, vault?: string): Promise<SetupLinkInfo> {
  const link = await s.ok<SetupLinkInfo>('admin', 'POST', '/admin/users', { username: name, author_name: name, vault });
  s.tokens[name] = (await setup(s, link.code, `${name}’s phone`)).json.token;
  return link;
}

/** The QR code as pixels, with four pixels for each module and an empty border of four modules. A decoder reads it. */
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

describe('the admin routes', () => {
  const s = useService({ people: ['nadia'] });

  it('reject all users but the admin, on all the routes below /admin and on invites', async () => {
    // All clients get the files of the admin page. Only the admin gets access to the other routes below /admin.
    const page = (path: string) => ['/admin', '/admin/'].includes(path) || /^\/admin\/[\w-]+\.(js|css)$/.test(path);
    const guarded = s.app.routes
      .filter((r) => r.method !== 'ALL' && (r.path.startsWith('/admin') || r.path.startsWith('/invites')))
      .filter((r) => !page(r.path));
    expect(guarded.length).toBeGreaterThan(20);
    for (const route of guarded) {
      const path = route.path.replace(/:\w+/g, '1');
      const r = await s.call('nadia', route.method, path, route.method === 'GET' ? undefined : {});
      expect(r.status, `${route.method} ${route.path}`).toBe(403);
    }
  });
});

describe('accounts that the admin makes', () => {
  const s = useService();
  let anna: SetupLinkInfo;

  it('have no password, but a setup link that contains their first vault', async () => {
    anna = await s.ok<SetupLinkInfo>('admin', 'POST', '/admin/users', {
      username: 'anna',
      author_name: 'Anna Example',
      vault: 'Travel',
    });
    expect(anna).toMatchObject({ username: 'anna', author_name: 'Anna Example', vault: 'Travel' });
    expect(anna.service_url).toBe('https://colab.example');
    expect(anna.link).toBe(`obsidian://vault-colab-setup?service=https%3A%2F%2Fcolab.example&code=${anna.code}`);
    expect(decodeQr(anna.qr)).toBe(anna.link);

    for (const password of ['', 'anything-at-all']) expect((await s.login('anna', password)).status).toBe(401);
    const users = await s.ok<{ username: string; has_password: number; author_email: string }[]>(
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

  it('log in one device with each link, and the device then uses the vault of the link', async () => {
    const r = await setup(s, anna.code, 'Anna’s phone');
    expect(r.status).toBe(200);
    s.tokens.anna = r.json.token;
    expect(r.json.user.username).toBe('anna');
    const me = await s.ok<{ vaults: { id: number; name: string }[] }>('anna', 'GET', '/me');
    expect(me.vaults).toEqual([expect.objectContaining({ id: r.json.vault_id, name: 'Travel' })]);

    expect((await setup(s, anna.code, 'someone else')).status).toBe(403);
    const links = await s.ok<Record<string, unknown>[]>('admin', 'GET', '/admin/setup-links');
    expect(links[0]).toMatchObject({ username: 'anna', vault: 'Travel', used_device: 'Anna’s phone' });
    expect(JSON.stringify(links)).not.toContain(anna.code);
    expect(JSON.stringify(links)).not.toMatch(/hash/);
  });

  it('are only for the admin, and use a username only one time in all letter cases', async () => {
    expect((await s.call('anna', 'POST', '/admin/users', { username: 'bob', author_name: 'Bob' })).status).toBe(403);
    expect((await s.call('anna', 'GET', '/admin/setup-links')).status).toBe(403);
    expect((await s.call('admin', 'POST', '/admin/users', { username: 'ANNA', author_name: 'A' })).status).toBe(409);
    expect((await s.call('admin', 'POST', '/admin/users', { username: 'x', author_name: 'X' })).status).toBe(400);
  });

  it('get more setup links while they are enabled, only for their own vaults', async () => {
    const vaultId = (await s.ok<{ vaults: { id: number }[] }>('anna', 'GET', '/me')).vaults[0]!.id;
    const bob = await s.ok<SetupLinkInfo>('admin', 'POST', '/admin/users', { username: 'bob', author_name: 'Bob' });
    expect(bob.vault).toBeNull();
    const bobId = await userId(s, 'bob');

    expect((await s.call('admin', 'POST', `/admin/users/${bobId}/setup-links`, { vault_id: vaultId })).status).toBe(
      404,
    );
    const second = await s.ok<SetupLinkInfo>('admin', 'POST', `/admin/users/${bobId}/setup-links`);
    expect(second.code).not.toBe(bob.code);
    const desk = await setup(s, second.code, 'Bob’s desk');
    expect(desk.json.vault_id).toBeNull();

    await s.ok('admin', 'POST', `/admin/users/${bobId}/disable`);
    expect((await s.call('admin', 'POST', `/admin/users/${bobId}/setup-links`)).status).toBe(409);
    // A link from before the account was disabled is not valid while the account is disabled.
    expect((await setup(s, bob.code)).status).toBe(403);
    await s.ok('admin', 'POST', `/admin/users/${bobId}/enable`);
    expect((await setup(s, bob.code)).status).toBe(200);
  });

  it('reject an expired link and a revoked link, and keep a used link', async () => {
    const annaId = await userId(s, 'anna');
    const expired = await s.ok<SetupLinkInfo>('admin', 'POST', `/admin/users/${annaId}/setup-links`);
    s.db.run('UPDATE setup_codes SET expires_at = ? WHERE id = ?', '2000-01-01T00:00:00.000Z', expired.id);
    expect((await setup(s, expired.code)).status).toBe(403);

    const revoked = await s.ok<SetupLinkInfo>('admin', 'POST', `/admin/users/${annaId}/setup-links`);
    await s.ok('admin', 'DELETE', `/admin/setup-links/${revoked.id}`);
    expect((await setup(s, revoked.code)).status).toBe(403);
    expect((await s.call('admin', 'DELETE', `/admin/setup-links/${anna.id}`)).status).toBe(404);
  });
});

describe('setup links for a device of the same user', () => {
  const s = useService({ people: ['dana', 'erik'] });
  type Session = { device_name: string; current: boolean };

  it('log the device in without the password of the account, and select the vault', async () => {
    const vault = await s.ok<{ id: number }>('dana', 'POST', '/vaults', { name: 'Notes' });
    const before = Date.now();
    const link = await s.ok<SetupLinkInfo>('dana', 'POST', '/setup-links', { vault_id: vault.id });
    expect(link).toMatchObject({ username: 'dana', vault: 'Notes', service_url: 'https://colab.example' });
    expect(decodeQr(link.qr)).toBe(link.link);
    const minutes = (Date.parse(link.expires_at) - before) / 60_000;
    expect(minutes).toBeGreaterThan(14.9);
    expect(minutes).toBeLessThanOrEqual(15.1);

    const phone = await setup(s, link.code, 'Dana’s phone');
    expect(phone.status).toBe(200);
    expect(phone.json).toMatchObject({ user: { username: 'dana' }, vault_id: vault.id });
    const devices = await s.ok<Session[]>('dana', 'GET', '/sessions');
    expect(devices.map((d) => d.device_name)).toContain('Dana’s phone');
    expect((await setup(s, link.code, 'again')).status).toBe(403);

    const audit = await s.ok<{ actor: string; action: string; target: string; detail: string }[]>(
      'admin',
      'GET',
      '/admin/audit',
    );
    expect(audit).toContainEqual(
      expect.objectContaining({
        actor: 'dana',
        action: 'setup_link.created',
        target: 'dana',
        detail: 'for a device of their own, the vault Notes',
      }),
    );
    expect(JSON.stringify(audit)).not.toContain(link.code);
  });

  it('contain only a vault of the user, or no vault, and the device then asks', async () => {
    const danas = (await s.ok<{ vaults: { id: number }[] }>('dana', 'GET', '/me')).vaults[0]!.id;
    expect((await s.call('erik', 'POST', '/setup-links', { vault_id: danas })).status).toBe(404);
    const link = await s.ok<SetupLinkInfo>('erik', 'POST', '/setup-links');
    expect(link.vault).toBeNull();
    expect((await setup(s, link.code)).json).toMatchObject({ user: { username: 'erik' }, vault_id: null });
  });

  it('are valid only if they are the last one, while the links from the admin stay valid', async () => {
    const erikId = await userId(s, 'erik');
    const admins = await s.ok<SetupLinkInfo>('admin', 'POST', `/admin/users/${erikId}/setup-links`);
    const first = await s.ok<SetupLinkInfo>('erik', 'POST', '/setup-links');
    const second = await s.ok<SetupLinkInfo>('erik', 'POST', '/setup-links');
    expect((await setup(s, first.code)).status).toBe(403);
    expect((await setup(s, second.code)).status).toBe(200);
    expect((await setup(s, admins.code)).status).toBe(200);
  });

  it('must have a session', async () => {
    expect((await s.call(null, 'POST', '/setup-links')).status).toBe(401);
  });
});

describe('the reset of a login', () => {
  const s = useService({ people: ['carla'] });

  it('ends all the sessions, deletes the password, revokes open links, and gives a new link', async () => {
    const carlaId = await userId(s, 'carla');
    const open = await s.ok<SetupLinkInfo>('admin', 'POST', `/admin/users/${carlaId}/setup-links`);

    const fresh = await s.ok<SetupLinkInfo>('admin', 'POST', `/admin/users/${carlaId}/setup-links`, { reset: true });
    expect((await s.call('carla', 'GET', '/me')).status).toBe(401);
    expect((await s.login('carla', passwordOf('carla'))).status).toBe(401);
    expect((await setup(s, open.code)).status).toBe(403);
    expect((await setup(s, fresh.code)).status).toBe(200);
  });

  it("is not available for the admin's own account or for an unknown account", async () => {
    const adminId = await userId(s, 'admin');
    expect((await s.call('admin', 'POST', `/admin/users/${adminId}/setup-links`, { reset: true })).status).toBe(409);
    expect((await s.call('admin', 'GET', '/me')).status).toBe(200);
    expect((await s.call('admin', 'POST', '/admin/users/999999/setup-links')).status).toBe(404);
  });
});

describe('the setup endpoint', () => {
  const s = useService();

  it('has a rate limit for each client address, the same as the login', async () => {
    const limited = createApp(s.db, { ...s.config, rateLimits: { loginsPerMinute: 2 } }).app;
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
  it('give the same text again when a decoder reads them, also for a long service URL', () => {
    const long = `obsidian://vault-colab-setup?service=${encodeURIComponent(`https://${'notes.'.repeat(30)}example.org:8443`)}&code=${'A'.repeat(32)}`;
    for (const text of ['obsidian://vault-colab-setup?service=x&code=y', long]) {
      expect(decodeQr(qrCode(text))).toBe(text);
    }
  });
});

describe('status', () => {
  const s = useService({ people: ['anna'] });

  it('keeps the plugin version that each device sends, and rejects a value that is not a version', async () => {
    const r = await s.login('admin', ADMIN_PASSWORD);
    const report = (version: string) =>
      s.app.request('/me', { headers: { authorization: `Bearer ${r.json.token}`, 'x-vault-colab-version': version } });
    await report('0.5.0');
    await report('<b>not a version</b>');
    const sessions = await s.ok<{ client_version: string | null; current: boolean }[]>(
      'admin',
      'GET',
      '/admin/sessions',
    );
    expect(sessions.map((x) => x.client_version)).toContain('0.5.0');
    expect(JSON.stringify(sessions)).not.toContain('not a version');
  });

  it('shows the condition of the service and of each repo, only to the admin', async () => {
    const remote = await s.newRemote('status');
    const repo = await s.ok<{ id: number }>('admin', 'POST', '/repos', {
      url: remote,
      branch: 'main',
      auth_kind: 'none',
    });
    await s.ok('admin', 'POST', `/repos/${repo.id}/verify`);

    expect((await s.call('anna', 'GET', '/admin/status')).status).toBe(403);
    const status = await s.ok<{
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

  it('reads the memory of the container from cgroup v2 or v1, and gives null for no limit', async () => {
    const v2 = join(s.root, 'cgroup2');
    await mkdir(v2);
    await writeFile(join(v2, 'memory.max'), '268435456\n');
    await writeFile(join(v2, 'memory.current'), '73400320\n');
    expect(await cgroupMemory(v2)).toEqual({ limit: 268435456, current: 73400320 });
    await writeFile(join(v2, 'memory.max'), 'max\n');
    expect((await cgroupMemory(v2)).limit).toBeNull();

    const v1 = join(s.root, 'cgroup1');
    await mkdir(join(v1, 'memory'), { recursive: true });
    await writeFile(join(v1, 'memory', 'memory.limit_in_bytes'), '9223372036854771712\n');
    await writeFile(join(v1, 'memory', 'memory.usage_in_bytes'), '1000\n');
    expect(await cgroupMemory(v1)).toEqual({ limit: null, current: 1000 });
    expect(await cgroupMemory(join(s.root, 'nowhere'))).toEqual({ limit: null, current: null });
  });
});

describe('audit log', () => {
  type Entry = { id: number; actor: string | null; action: string; target: string | null; detail: string | null };
  const s = useService({ people: ['carla'] });
  /** All the setup codes in the test, to make sure that no code goes into the log. */
  const codes: string[] = [];

  beforeAll(async () => {
    const anna = await created(s, 'anna', 'Travel');
    codes.push(anna.code);
    const annaId = await userId(s, 'anna');
    const revoked = await s.ok<SetupLinkInfo>('admin', 'POST', `/admin/users/${annaId}/setup-links`);
    codes.push(revoked.code);
    await s.ok('admin', 'DELETE', `/admin/setup-links/${revoked.id}`);

    const carlaId = await userId(s, 'carla');
    codes.push(
      (await s.ok<SetupLinkInfo>('admin', 'POST', `/admin/users/${carlaId}/setup-links`, { reset: true })).code,
    );
    await s.login('carla', passwordOf('carla'));

    codes.push(
      (await s.ok<SetupLinkInfo>('admin', 'POST', '/admin/users', { username: 'bob', author_name: 'Bob' })).code,
    );
    await s.ok('admin', 'POST', `/admin/users/${await userId(s, 'bob')}/disable`);

    const repo = await s.ok<{ id: number }>('admin', 'POST', '/repos', {
      url: await s.newRemote('logged'),
      branch: 'main',
      auth_kind: 'none',
    });
    await s.ok('admin', 'POST', `/repos/${repo.id}/verify`);
  });

  it('records accounts, logins and repos, only for the admin, without secrets', async () => {
    expect((await s.call('anna', 'GET', '/admin/audit')).status).toBe(403);
    await s.login('nobody-here', 'some-password');
    const entries = await s.ok<Entry[]>('admin', 'GET', '/admin/audit');
    const has = (e: Partial<Entry>) => expect(entries).toContainEqual(expect.objectContaining(e));
    has({ actor: 'admin', action: 'account.created', target: 'anna', detail: 'first vault Travel' });
    has({ actor: 'anna', action: 'login.setup_link', target: 'anna’s phone' });
    has({ actor: 'admin', action: 'login.reset', target: 'carla' });
    has({ actor: 'carla', action: 'account.registered', target: 'carla' });
    has({ actor: null, action: 'login.failed', target: 'carla', detail: 'incorrect password' });
    has({ actor: null, action: 'login.failed', target: null, detail: 'unknown username' });
    has({ actor: 'admin', action: 'account.disabled', target: 'bob' });
    has({ actor: 'admin', action: 'setup_link.revoked', target: 'anna' });
    has({ actor: 'admin', action: 'repo.connected', detail: 'branch main, none' });
    has({ actor: 'admin', action: 'repo.verified', detail: 'ok' });

    const text = JSON.stringify(entries);
    for (const code of codes) expect(text).not.toContain(code);
    expect(text).not.toMatch(/carla-password|some-password|nobody-here|admin-password/);
    expect(entries.map((e) => e.id)).toEqual([...entries.map((e) => e.id)].sort((a, b) => b - a));
  });

  it('gives older pages by id, and rejects an incorrect id', async () => {
    const newest = await s.ok<Entry[]>('admin', 'GET', '/admin/audit');
    const older = await s.ok<Entry[]>('admin', 'GET', `/admin/audit?before=${newest[2]!.id}`);
    expect(older[0]!.id).toBe(newest[3]!.id);
    expect((await s.call('admin', 'GET', '/admin/audit?before=x')).status).toBe(400);
  });

  it('deletes entries that are older than one year', async () => {
    s.db.run("INSERT INTO audit_log (at, actor, action) VALUES ('2000-01-01T00:00:00.000Z', 'admin', 'old.entry')");
    // A new service process deletes old entries at its first entry.
    const fresh = createApp(s.db, s.config).app;
    await fresh.request('/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'wrong', device_name: 'x' }),
    });
    expect(s.db.get("SELECT 1 AS x FROM audit_log WHERE action = 'old.entry'")).toBeUndefined();
  });
});

describe('vaults and repos from the admin page', () => {
  type Me = {
    vaults: { id: number; name: string; mounts: { id: number; kind: string; repo_id: number | null }[] }[];
    repos: { id: number; owners: string[] }[];
  };
  const s = useService();
  beforeAll(() => created(s, 'anna', 'Travel'));

  it('makes, renames and deletes the vault of a user, and deletes only an empty vault', async () => {
    const anna = await userId(s, 'anna');
    expect((await s.call('anna', 'POST', `/admin/users/${anna}/vaults`, { name: 'Work' })).status).toBe(403);
    const work = await s.ok<{ id: number }>('admin', 'POST', `/admin/users/${anna}/vaults`, { name: 'Work' });
    expect((await s.call('admin', 'POST', `/admin/users/${anna}/vaults`, { name: 'Work' })).status).toBe(409);
    expect((await s.call('admin', 'PATCH', `/admin/vaults/${work.id}`, { name: 'Travel' })).status).toBe(409);
    await s.ok('admin', 'PATCH', `/admin/vaults/${work.id}`, { name: 'Job' });
    const me = await s.ok<Me>('anna', 'GET', '/me');
    expect(me.vaults.map((v) => v.name)).toEqual(['Job', 'Travel']);
    await s.ok('admin', 'DELETE', `/admin/vaults/${work.id}`);
    expect((await s.ok<Me>('anna', 'GET', '/me')).vaults.map((v) => v.name)).toEqual(['Travel']);
    expect((await s.call('admin', 'DELETE', '/admin/vaults/999999')).status).toBe(404);
  });

  it("sets a repo of the admin as the repo of a user's vault, and the user becomes an owner and can keep it alone", async () => {
    const remote = await s.newRemote('anna-travel');
    const repo = await s.ok<{ id: number }>('admin', 'POST', '/repos', { url: remote, auth_kind: 'none' });
    await s.ok('admin', 'POST', `/repos/${repo.id}/verify`);
    const travel = (await s.ok<Me>('anna', 'GET', '/me')).vaults.find((v) => v.name === 'Travel')!;

    await s.ok('admin', 'PUT', `/admin/vaults/${travel.id}/root`, { repo_id: repo.id });
    let me = await s.ok<Me>('anna', 'GET', '/me');
    expect(me.repos.find((r) => r.id === repo.id)?.owners).toEqual(['admin', 'anna']);
    const rootMount = me.vaults.find((v) => v.id === travel.id)!.mounts.find((m) => m.kind === 'root')!;
    expect(rootMount.repo_id).toBe(repo.id);

    // If a vault has a repo, its user must delete it.
    expect((await s.call('admin', 'DELETE', `/admin/vaults/${travel.id}`)).status).toBe(409);

    // The admin leaves the repo, and Anna syncs it alone.
    await s.ok('admin', 'DELETE', `/repos/${repo.id}/owners/admin`);
    me = await s.ok<Me>('anna', 'GET', '/me');
    expect(me.repos.find((r) => r.id === repo.id)?.owners).toEqual(['anna']);
    expect((await s.call('anna', 'GET', `/mounts/${rootMount.id}/tree`)).status).toBe(200);

    const entries = await s.ok<{ action: string; target: string; detail: string }[]>('admin', 'GET', '/admin/audit');
    expect(entries).toContainEqual(
      expect.objectContaining({ action: 'repo.owner_added', target: remote, detail: 'anna' }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({ action: 'vault.repo_set', target: 'Travel', detail: `of anna: ${remote}` }),
    );
  });

  it('accepts only a repo that the admin owns, and clears the repo of a vault', async () => {
    const remote = await s.newRemote('annas-own');
    const own = await s.ok<{ id: number }>('anna', 'POST', '/repos', { url: remote, auth_kind: 'none' });
    const travel = (await s.ok<Me>('anna', 'GET', '/me')).vaults.find((v) => v.name === 'Travel')!;
    expect((await s.call('admin', 'PUT', `/admin/vaults/${travel.id}/root`, { repo_id: own.id })).status).toBe(404);

    await s.ok('admin', 'PUT', `/admin/vaults/${travel.id}/root`, { repo_id: null });
    const after = (await s.ok<Me>('anna', 'GET', '/me')).vaults.find((v) => v.id === travel.id)!;
    expect(after.mounts).toEqual([]);
  });
});

describe('accounts, other actions', () => {
  const s = useService();
  beforeAll(() => created(s, 'anna', 'Travel'));

  it('changes the author name, the email and the admin role, but never the role of the same admin', async () => {
    const anna = await userId(s, 'anna');
    const changed = await s.ok<{ author_name: string; author_email: string; is_admin: boolean }>(
      'admin',
      'PATCH',
      `/admin/users/${anna}`,
      { author_name: 'Anna B. Example', author_email: 'anna@example.org', is_admin: true },
    );
    expect(changed).toMatchObject({ author_name: 'Anna B. Example', author_email: 'anna@example.org', is_admin: true });
    expect((await s.call('anna', 'GET', '/admin/users')).status).toBe(200);
    await s.ok('admin', 'PATCH', `/admin/users/${anna}`, { is_admin: false });
    expect((await s.call('anna', 'GET', '/admin/users')).status).toBe(403);

    const self = await userId(s, 'admin');
    expect((await s.call('admin', 'PATCH', `/admin/users/${self}`, { is_admin: false })).status).toBe(409);
    expect((await s.call('anna', 'PATCH', `/admin/users/${anna}`, { is_admin: true })).status).toBe(403);
    const entries = await s.ok<{ action: string; target: string; detail: string }[]>('admin', 'GET', '/admin/audit');
    expect(entries).toContainEqual(
      expect.objectContaining({ action: 'account.changed', target: 'anna', detail: 'is not an admin now' }),
    );
  });

  it('lets an account without a password set its first one, and after that asks for it', async () => {
    const first = { password: { current: '', new: 'anna-first-password' } };
    await s.ok('anna', 'PATCH', '/me', first);
    expect((await s.login('anna', 'anna-first-password')).status).toBe(200);
    expect((await s.call('anna', 'PATCH', '/me', { password: { current: '', new: 'another-password' } })).status).toBe(
      403,
    );
  });

  it('puts a label on invites, and accepts the request of the plugin without a body', async () => {
    await s.ok('admin', 'POST', '/invites', { label: 'for Erin' });
    await s.ok('admin', 'POST', '/invites');
    const invites = await s.ok<{ label: string | null }[]>('admin', 'GET', '/admin/invites');
    expect(invites.slice(0, 2).map((i) => i.label)).toEqual([null, 'for Erin']);
  });

  it('deletes only a disabled account without dependent items, with its vaults and ownerships', async () => {
    const remote = await s.newRemote('dora');
    const repo = await s.ok<{ id: number }>('admin', 'POST', '/repos', { url: remote, auth_kind: 'none' });
    await s.ok('admin', 'POST', `/repos/${repo.id}/verify`);
    await s.ok<SetupLinkInfo>('admin', 'POST', '/admin/users', {
      username: 'dora',
      author_name: 'Dora',
      vault: 'Notes',
    });
    const dora = await userId(s, 'dora');
    const overview = await s.ok<{ vaults: { id: number; username: string }[] }>('admin', 'GET', '/admin/overview');
    const vault = overview.vaults.find((v) => v.username === 'dora')!;
    await s.ok('admin', 'PUT', `/admin/vaults/${vault.id}/root`, { repo_id: repo.id });

    expect((await s.call('admin', 'DELETE', `/admin/users/${dora}`)).status).toBe(409);
    await s.ok('admin', 'POST', `/admin/users/${dora}/disable`);
    expect((await s.call('anna', 'DELETE', `/admin/users/${dora}`)).status).toBe(403);
    await s.ok('admin', 'DELETE', `/admin/users/${dora}`);
    expect(await s.call('admin', 'GET', '/admin/users').then((r) => JSON.stringify(r.json))).not.toContain('"dora"');
    expect(s.db.get('SELECT 1 AS x FROM vaults WHERE id = ?', vault.id)).toBeUndefined();
    const owners = await s.ok<{ repos: { id: number; owners: string[] }[] }>('admin', 'GET', '/me');
    expect(owners.repos.find((r) => r.id === repo.id)?.owners).toEqual(['admin']);
    // The name is available again.
    await s.ok('admin', 'POST', '/admin/users', { username: 'dora', author_name: 'Another Dora' });
  });

  it('rejects the account of the same admin, an active account, and the only owner of a repo', async () => {
    expect((await s.call('admin', 'DELETE', `/admin/users/${await userId(s, 'admin')}`)).status).toBe(409);
    // Anna is the only owner of a repo that she connected.
    await s.ok('anna', 'POST', '/repos', { url: await s.newRemote('annas-own'), auth_kind: 'none' });
    const anna = await userId(s, 'anna');
    await s.ok('admin', 'POST', `/admin/users/${anna}/disable`);
    const r = await s.call<{ error: string }>('admin', 'DELETE', `/admin/users/${anna}`);
    expect([r.status, r.json.error]).toEqual([409, 'only_owner']);
    await s.ok('admin', 'POST', `/admin/users/${anna}/enable`);
  });

  it('never accepts a used invite again after its account is deleted', async () => {
    const invite = await s.ok<{ token: string }>('admin', 'POST', '/invites', { label: 'for Erin' });
    const register = () =>
      s.call(null, 'POST', '/register', {
        invite: invite.token,
        username: 'erin',
        password: 'erin-password',
        author_name: 'E',
      });
    expect((await register()).status).toBe(201);
    const erin = await userId(s, 'erin');
    await s.ok('admin', 'POST', `/admin/users/${erin}/disable`);
    await s.ok('admin', 'DELETE', `/admin/users/${erin}`);
    expect((await register()).status).toBe(403);
    const listed = await s.ok<{ label: string; used_at: string | null }[]>('admin', 'GET', '/admin/invites');
    expect(listed.find((i) => i.label === 'for Erin' && i.used_at)).toBeDefined();
  });
});
