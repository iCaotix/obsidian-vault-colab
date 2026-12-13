import type { SetupLinkInfo } from '@vault-colab/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { b64, type Service, startService } from './service.ts';

// The audit log (design doc: Accounts, admin page). Each action on accounts and
// shares writes one entry, from its domain function. A rejected action writes
// none. Each test has its own service.

interface Entry {
  action: string;
  actor: string | null;
  target: string | null;
}

const started: Service[] = [];

afterEach(async () => {
  for (const s of started.splice(0)) await s.close();
});

/** A new service with its admin logged in, and the checks on its audit log. */
async function service() {
  const s = await startService();
  started.push(s);
  const { ok, call } = s;
  const entries = () => ok<Entry[]>('admin', 'GET', '/admin/audit');
  /** Runs one action. It must add exactly one entry, of this action and by this actor. */
  const step = async <T>(action: string, actor: string | null, run: () => Promise<T>): Promise<T> => {
    const before = (await entries()).length;
    const result = await run();
    const after = await entries();
    expect(after.length - before, action).toBe(1);
    expect(after[0], action).toMatchObject({ action, actor });
    return result;
  };
  /** A rejected action: its status, and no entry. */
  const refused = async (status: number, who: string | null, method: string, path: string, body?: unknown) => {
    const before = (await entries()).length;
    expect((await call(who, method, path, body)).status, `${method} ${path}`).toBe(status);
    expect((await entries()).length, `${method} ${path}`).toBe(before);
  };
  /** Registers a user with an invite and logs them in. Returns their id. */
  const user = async (name: string) => {
    await s.register(name);
    return (await ok<{ id: number; username: string }[]>('admin', 'GET', '/admin/users')).find(
      (u) => u.username === name,
    )!.id;
  };
  return { ...s, step, refused, user };
}

describe('the audit log', () => {
  it('has one entry for each action on invites, on logins and on the account of the user', async () => {
    const { ok, call, session, step, refused } = await service();

    const invite = await step('invite.created', 'admin', () =>
      ok<{ id: string; token: string }>('admin', 'POST', '/invites', { label: 'for Bea' }),
    );
    const spare = await ok<{ id: string }>('admin', 'POST', '/invites');
    await step('invite.revoked', 'admin', () => ok('admin', 'DELETE', `/invites/${spare.id}`));
    await refused(404, 'admin', 'DELETE', `/invites/${spare.id}`);

    const register = { invite: invite.token, username: 'bea', password: 'bea-password', author_name: 'Bea' };
    await step('account.registered', 'bea', () => ok(null, 'POST', '/register', register));
    await refused(403, null, 'POST', '/register', { ...register, username: 'bea2' });

    await step('login', 'bea', () => session('bea', 'bea-password', 'laptop'));
    await step('login.failed', null, () =>
      call(null, 'POST', '/login', { ...register, device_name: 'x', password: 'no' }),
    );
    await session('bea', 'bea-password', 'phone');

    await step('account.changed', 'bea', () => ok('bea', 'PATCH', '/me', { author_name: 'Bea B.' }));
    await refused(403, 'bea', 'PATCH', '/me', { password: { current: 'wrong', new: 'bea-password-2' } });
    await step('account.password_changed', 'bea', () =>
      ok('bea', 'PATCH', '/me', { password: { current: 'bea-password', new: 'bea-password-2' } }),
    );

    // The new password ended the session of the laptop. Only the session of the phone is there, and Bea ends it.
    const sessions = await ok<{ id: number; current: boolean }[]>('bea', 'GET', '/sessions');
    expect(sessions).toEqual([expect.objectContaining({ current: true })]);
    const adminSession = (await ok<{ id: number; username: string }[]>('admin', 'GET', '/admin/sessions')).find(
      (s) => s.username === 'admin',
    )!;
    await refused(404, 'bea', 'DELETE', `/sessions/${adminSession.id}`);
    await step('session.ended', 'bea', () => ok('bea', 'DELETE', `/sessions/${sessions[0]!.id}`));
  });

  it('has one entry for each action of the admin on accounts and on their setup links', async () => {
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
    const { newRemote, ok, step, refused, user } = await service();
    await user('erin');
    const remote = await newRemote('trips');
    const repo = await ok<{ id: number }>('admin', 'POST', '/repos', { url: remote, auth_kind: 'none' });
    await ok('admin', 'POST', `/repos/${repo.id}/verify`);
    const vault = await ok<{ id: number }>('admin', 'POST', '/vaults', { name: 'Trips' });
    const mount = (
      await ok<{ mounts: { id: number }[] }>('admin', 'PUT', `/vaults/${vault.id}/root`, { repo_id: repo.id })
    ).mounts[0]!.id;
    await ok('admin', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Rome/plan.md', content: b64('# Rome\n') }],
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
    // The share is already stopped. There is nothing more to log.
    const before = await ok<Entry[]>('admin', 'GET', '/admin/audit');
    await ok('admin', 'DELETE', `/shares/${again.id}`);
    expect(await ok<Entry[]>('admin', 'GET', '/admin/audit')).toHaveLength(before.length);
  });
});
