import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SetupLinkInfo } from '@vault-colab/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { bootstrapAdmin, createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { Db } from '../src/db.ts';
import { git } from '../src/git/exec.ts';

// The audit log (design doc: Accounts, admin page): each action on accounts
// and shares writes one entry, from its domain function, and a refused one
// writes none. Each test has a service of its own.

interface Entry {
  action: string;
  actor: string | null;
  target: string | null;
}

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** A fresh service with its admin logged in, and helpers to call it as someone. */
async function service() {
  const root = await mkdtemp(join(tmpdir(), 'vault-colab-audit-'));
  roots.push(root);
  const config: Config = {
    port: 0,
    dataDir: root,
    dbFile: join(root, 'db.sqlite'),
    clonesDir: join(root, 'clones'),
    masterKey: Buffer.alloc(32, 7),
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
  const db = new Db(config.dbFile);
  await bootstrapAdmin(db, config);
  const { app } = createApp(db, config);
  const tokens: Record<string, string> = {};

  const call = async <T = unknown>(who: string | null, method: string, path: string, body?: unknown) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (who) headers.authorization = `Bearer ${tokens[who]}`;
    const res = await app.request(path, { method, headers, body: body === undefined ? null : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, json: (text ? JSON.parse(text) : null) as T };
  };
  const ok = async <T = unknown>(who: string | null, method: string, path: string, body?: unknown): Promise<T> => {
    const r = await call<T>(who, method, path, body);
    if (r.status >= 300) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(r.json)}`);
    return r.json;
  };
  const login = async (username: string, password: string, device = 'test') => {
    tokens[username] = (
      await ok<{ token: string }>(null, 'POST', '/login', { username, password, device_name: device })
    ).token;
  };
  const entries = () => ok<Entry[]>('admin', 'GET', '/admin/audit');
  /** Run one action: it must add exactly one entry, of this action, by this actor. */
  const step = async <T>(action: string, actor: string | null, run: () => Promise<T>): Promise<T> => {
    const before = (await entries()).length;
    const result = await run();
    const after = await entries();
    expect(after.length - before, action).toBe(1);
    expect(after[0], action).toMatchObject({ action, actor });
    return result;
  };
  /** A refused action: its status, and no entry. */
  const refused = async (status: number, who: string | null, method: string, path: string, body?: unknown) => {
    const before = (await entries()).length;
    expect((await call(who, method, path, body)).status, `${method} ${path}`).toBe(status);
    expect((await entries()).length, `${method} ${path}`).toBe(before);
  };
  /** A user registered with an invite, and logged in. */
  const user = async (name: string) => {
    const invite = await ok<{ token: string }>('admin', 'POST', '/invites');
    await ok(null, 'POST', '/register', {
      invite: invite.token,
      username: name,
      password: `${name}-password`,
      author_name: name,
    });
    await login(name, `${name}-password`);
    return (await ok<{ id: number; username: string }[]>('admin', 'GET', '/admin/users')).find(
      (u) => u.username === name,
    )!.id;
  };

  await login('admin', 'admin-password-123');
  return { root, db, call, ok, login, step, refused, user };
}

describe('the audit log', () => {
  it('has one entry for each action on invites, logins and a user’s own account', async () => {
    const { ok, call, login, step, refused } = await service();

    const invite = await step('invite.created', 'admin', () =>
      ok<{ id: string; token: string }>('admin', 'POST', '/invites', { label: 'for Bea' }),
    );
    const spare = await ok<{ id: string }>('admin', 'POST', '/invites');
    await step('invite.revoked', 'admin', () => ok('admin', 'DELETE', `/invites/${spare.id}`));
    await refused(404, 'admin', 'DELETE', `/invites/${spare.id}`);

    const register = { invite: invite.token, username: 'bea', password: 'bea-password', author_name: 'Bea' };
    await step('account.registered', 'bea', () => ok(null, 'POST', '/register', register));
    await refused(403, null, 'POST', '/register', { ...register, username: 'bea2' });

    await step('login', 'bea', () => login('bea', 'bea-password', 'laptop'));
    await step('login.failed', null, () =>
      call(null, 'POST', '/login', { ...register, device_name: 'x', password: 'no' }),
    );
    await login('bea', 'bea-password', 'phone');

    await step('account.changed', 'bea', () => ok('bea', 'PATCH', '/me', { author_name: 'Bea B.' }));
    await refused(403, 'bea', 'PATCH', '/me', { password: { current: 'wrong', new: 'bea-password-2' } });
    await step('account.password_changed', 'bea', () =>
      ok('bea', 'PATCH', '/me', { password: { current: 'bea-password', new: 'bea-password-2' } }),
    );

    // The new password ended the laptop's session; only the phone's is left, and Bea ends it.
    const sessions = await ok<{ id: number; current: boolean }[]>('bea', 'GET', '/sessions');
    expect(sessions).toEqual([expect.objectContaining({ current: true })]);
    const adminSession = (await ok<{ id: number; username: string }[]>('admin', 'GET', '/admin/sessions')).find(
      (s) => s.username === 'admin',
    )!;
    await refused(404, 'bea', 'DELETE', `/sessions/${adminSession.id}`);
    await step('session.ended', 'bea', () => ok('bea', 'DELETE', `/sessions/${sessions[0]!.id}`));
  });

  it('has one entry for each action of the admin on accounts and their setup links', async () => {
    const { ok, step, refused, user, call } = await service();
    const link = await step('account.created', 'admin', () =>
      ok<SetupLinkInfo>('admin', 'POST', '/admin/users', { username: 'carl', author_name: 'Carl', vault: 'Notes' }),
    );
    await step('login.setup_link', 'carl', () => ok(null, 'POST', '/setup', { code: link.code, device_name: 'phone' }));
    const carl = (await ok<{ id: number; username: string }[]>('admin', 'GET', '/admin/users')).find(
      (u) => u.username === 'carl',
    )!.id;

    await step('account.changed', 'admin', () => ok('admin', 'PATCH', `/admin/users/${carl}`, { author_name: 'C.' }));
    const another = await step('setup_link.created', 'admin', () =>
      ok<SetupLinkInfo>('admin', 'POST', `/admin/users/${carl}/setup-links`),
    );
    await step('setup_link.revoked', 'admin', () => ok('admin', 'DELETE', `/admin/setup-links/${another.id}`));
    await refused(404, 'admin', 'DELETE', `/admin/setup-links/${another.id}`);
    await step('login.reset', 'admin', () => ok('admin', 'POST', `/admin/users/${carl}/setup-links`, { reset: true }));

    const dora = await user('dora');
    const doras = (await ok<{ id: number; username: string }[]>('admin', 'GET', '/admin/sessions')).find(
      (s) => s.username === 'dora',
    )!;
    await step('session.ended', 'admin', () => ok('admin', 'DELETE', `/admin/sessions/${doras.id}`));

    await refused(409, 'admin', 'DELETE', `/admin/users/${dora}`);
    await step('account.disabled', 'admin', () => ok('admin', 'POST', `/admin/users/${dora}/disable`));
    await step('account.enabled', 'admin', () => ok('admin', 'POST', `/admin/users/${dora}/enable`));
    await ok('admin', 'POST', `/admin/users/${dora}/disable`);
    await step('account.deleted', 'admin', () => ok('admin', 'DELETE', `/admin/users/${dora}`));
    expect((await call('admin', 'DELETE', `/admin/users/${dora}`)).status).toBe(404);
  });

  it('has one entry for each action on a share', async () => {
    const { root, ok, step, refused, user } = await service();
    await user('erin');
    const remote = join(root, 'trips.git');
    await git(['init', '--quiet', '--bare', '--initial-branch=main', remote]);
    const repo = await ok<{ id: number }>('admin', 'POST', '/repos', { url: remote, auth_kind: 'none' });
    await ok('admin', 'POST', `/repos/${repo.id}/verify`);
    const vault = await ok<{ id: number }>('admin', 'POST', '/vaults', { name: 'Trips' });
    const mount = (
      await ok<{ mounts: { id: number }[] }>('admin', 'PUT', `/vaults/${vault.id}/root`, { repo_id: repo.id })
    ).mounts[0]!.id;
    await ok('admin', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Rome/plan.md', content: Buffer.from('# Rome\n').toString('base64') }],
    });
    const erinVault = await ok<{ id: number }>('erin', 'POST', '/vaults', { name: 'Erin' });

    const offer = { repo_id: repo.id, path: 'Rome', recipient: 'erin', mode: 'rw' };
    const share = await step('share.offered', 'admin', () => ok<{ id: number }>('admin', 'POST', '/shares', offer));
    await refused(409, 'admin', 'POST', '/shares', offer);
    await step('share.changed', 'admin', () => ok('admin', 'PATCH', `/shares/${share.id}`, { mode: 'ro' }));
    await refused(404, 'erin', 'PATCH', `/shares/${share.id}`, { mode: 'rw' });
    const add = { vault_id: erinVault.id, name: 'Rome' };
    await step('share.added', 'erin', () => ok('erin', 'POST', `/shares/${share.id}/mounts`, add));
    await refused(409, 'erin', 'POST', `/shares/${share.id}/mounts`, add);
    await step('share.left', 'erin', () => ok('erin', 'DELETE', `/shares/${share.id}`));

    const again = await ok<{ id: number }>('admin', 'POST', '/shares', offer);
    await step('share.stopped', 'admin', () => ok('admin', 'DELETE', `/shares/${again.id}`));
    // Stopped already: nothing more to log.
    const before = await ok<Entry[]>('admin', 'GET', '/admin/audit');
    await ok('admin', 'DELETE', `/shares/${again.id}`);
    expect(await ok<Entry[]>('admin', 'GET', '/admin/audit')).toHaveLength(before.length);
  });
});
