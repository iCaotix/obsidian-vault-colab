import { Hono } from 'hono';
import { inDays, now } from '../db.ts';
import { conflict, notFound } from '../errors.ts';
import { endSessionsAtPeers } from '../federation/sessions.ts';
import { adminOnly, body, type Deps, type Env, optionalBody, param, userInfo } from '../http/context.ts';
import * as S from '../http/schemas.ts';
import { randomToken, tokenHash } from '../security.ts';
import { createSetupLink } from '../setup.ts';
import { userById } from '../store/users.ts';

// The admin page's accounts (design doc: Accounts, admin page): invites,
// accounts the admin creates and changes, their setup links, disabling and
// deleting them. /admin/* is for admins only (app.ts); so are invites.

const INVITE_DAYS = 7;

export function adminAccountRoutes(deps: Deps) {
  const r = new Hono<Env>();
  const { db, config, audit, federation } = deps;

  r.post('/invites', adminOnly, async (c) => {
    const { label } = await optionalBody(c, S.InviteBody);
    const token = randomToken(24);
    const expires = inDays(INVITE_DAYS);
    const { id: inviteId } = db.run(
      'INSERT INTO invites (token_hash, created_by, created_at, expires_at, label) VALUES (?, ?, ?, ?, ?)',
      tokenHash(token),
      c.get('user').id,
      now(),
      expires,
      label || null,
    );
    audit.record(c.get('user').username, 'invite.created', label || null, `#${inviteId}`);
    return c.json({ id: String(inviteId), token, expires_at: expires }, 201);
  });

  r.delete('/invites/:id', adminOnly, (c) => {
    const r = db.run('DELETE FROM invites WHERE id = ? AND used_at IS NULL', param(c, 'id'));
    if (r.changes === 0) throw notFound();
    audit.record(c.get('user').username, 'invite.revoked', null, `#${param(c, 'id')}`);
    return c.body(null, 204);
  });

  r.get('/admin/users', (c) => {
    return c.json(
      db.all(
        `SELECT id, username, author_name, author_email, is_admin, state, created_at,
           password_hash != '' AS has_password, peer_id IS NOT NULL AS remote
         FROM users ORDER BY id`,
      ),
    );
  });

  /**
   * An account made by the admin: no password, and a setup link for its first
   * device instead; with a first vault, which the link names.
   */
  r.post('/admin/users', async (c) => {
    const admin = c.get('user');
    const b = await body(c, S.CreateUserBody);
    const link = db.tx(() => {
      if (db.get('SELECT 1 AS x FROM users WHERE username = ?', b.username)) throw conflict('username_taken');
      const { id: userId } = db.run(
        `INSERT INTO users (username, password_hash, author_name, author_email, is_admin, invited_by, created_at)
         VALUES (?, '', ?, ?, ?, ?, ?)`,
        b.username,
        b.author_name,
        b.author_email ?? `${b.username.toLowerCase()}@users.noreply.${config.publicHost}`,
        b.is_admin ? 1 : 0,
        admin.id,
        now(),
      );
      const vaultId = b.vault ? db.run('INSERT INTO vaults (user_id, name) VALUES (?, ?)', userId, b.vault).id : null;
      return createSetupLink(db, federation.url, { userId, vaultId, createdBy: admin.id });
    });
    const made = [b.is_admin ? 'an admin' : null, b.vault ? `first vault ${b.vault}` : null].filter(Boolean);
    audit.record(admin.username, 'account.created', b.username, made.join(', ') || null);
    return c.json(link, 201);
  });

  /** Change an account: author name and email, admin or not. Never the username, by which peers know it. */
  r.patch('/admin/users/:id', async (c) => {
    const admin = c.get('user');
    const target = userById(db, param(c, 'id'));
    if (!target || target.peer_id !== null) throw notFound();
    const b = await body(c, S.PatchUserBody);
    // The admin making the change stays one, so the service always keeps an admin.
    if (b.is_admin === false && target.id === admin.id) {
      throw conflict('cannot_demote_self', 'another admin can take your role');
    }
    const changed: string[] = [];
    if (b.author_name !== undefined && b.author_name !== target.author_name) {
      db.run('UPDATE users SET author_name = ? WHERE id = ?', b.author_name, target.id);
      changed.push(`name ${b.author_name}`);
    }
    if (b.author_email !== undefined && b.author_email !== target.author_email) {
      db.run('UPDATE users SET author_email = ? WHERE id = ?', b.author_email, target.id);
      changed.push(`email ${b.author_email}`);
    }
    if (b.is_admin !== undefined && (b.is_admin ? 1 : 0) !== target.is_admin) {
      db.run('UPDATE users SET is_admin = ? WHERE id = ?', b.is_admin ? 1 : 0, target.id);
      changed.push(b.is_admin ? 'made admin' : 'no longer admin');
    }
    if (changed.length > 0) audit.record(admin.username, 'account.changed', target.username, changed.join(', '));
    return c.json(userInfo(userById(db, target.id)!));
  });

  /**
   * Delete an account: a disabled one of this service, never the admin's own.
   * Refused while anything would be left without it: a repo it alone owns,
   * shares it offered that are still open, folders from users of peers. It
   * takes the account's vaults, ownerships and the shares to it; the audit
   * log keeps its name.
   */
  r.delete('/admin/users/:id', (c) => {
    const admin = c.get('user');
    const target = userById(db, param(c, 'id'));
    if (!target || target.peer_id !== null) throw notFound();
    if (target.id === admin.id) throw conflict('cannot_delete_self');
    if (target.state !== 'disabled') throw conflict('account_active', 'disable the account first');
    const alone = db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM repo_owners o WHERE o.user_id = ?
       AND NOT EXISTS (SELECT 1 FROM repo_owners p WHERE p.repo_id = o.repo_id AND p.user_id != o.user_id)`,
      target.id,
    )!.n;
    if (alone > 0) {
      throw conflict(
        'only_owner',
        `the account is the only owner of ${alone} repo(s): add an owner or disconnect them`,
      );
    }
    const offered = db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM shares WHERE created_by = ? AND state IN ('offered', 'active', 'broken')",
      target.id,
    )!.n;
    if (offered > 0) {
      throw conflict('open_shares', `the account shared ${offered} folder(s) still open: another owner stops them`);
    }
    const remote = db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM remote_offers WHERE recipient_id = ? AND state IN ('offered', 'active')",
      target.id,
    )!.n;
    if (remote > 0) {
      throw conflict('remote_shares', `users of peers share ${remote} folder(s) with the account: they stop them`);
    }
    db.tx(() => {
      // Everything that names the account goes, or forgets who it was.
      db.run('DELETE FROM shares WHERE recipient_id = ? OR created_by = ?', target.id, target.id);
      db.run('DELETE FROM vaults WHERE user_id = ?', target.id);
      db.run('DELETE FROM repo_owners WHERE user_id = ?', target.id);
      db.run('UPDATE repo_owners SET added_by = NULL WHERE added_by = ?', target.id);
      db.run('DELETE FROM invites WHERE created_by = ?', target.id);
      db.run('UPDATE invites SET used_by = NULL WHERE used_by = ?', target.id);
      db.run('UPDATE users SET invited_by = NULL WHERE invited_by = ?', target.id);
      db.run('UPDATE peers SET created_by = NULL WHERE created_by = ?', target.id);
      db.run('DELETE FROM peer_invites WHERE created_by = ?', target.id);
      db.run('DELETE FROM users WHERE id = ?', target.id);
    });
    audit.record(admin.username, 'account.deleted', target.username);
    return c.body(null, 204);
  });

  /**
   * Another setup link for an account: one more device. With `reset`, the
   * account's login starts over: every session ends, here and at peers, the
   * password is cleared, and open setup links stop working.
   */
  r.post('/admin/users/:id/setup-links', async (c) => {
    const admin = c.get('user');
    const target = userById(db, param(c, 'id'));
    if (!target || target.peer_id !== null) throw notFound();
    const b = await optionalBody(c, S.SetupLinkBody);
    if (target.state !== 'active') throw conflict('account_disabled', 'enable the account first');
    if (b.reset && target.id === admin.id) throw conflict('cannot_reset_self', 'change your own password instead');
    const vaultId = b.vault_id ?? null;
    if (vaultId !== null && !db.get('SELECT 1 AS x FROM vaults WHERE id = ? AND user_id = ?', vaultId, target.id)) {
      throw notFound('vault_not_found');
    }
    const link = db.tx(() => {
      if (b.reset) {
        db.run("UPDATE users SET password_hash = '' WHERE id = ?", target.id);
        db.run('DELETE FROM sessions WHERE user_id = ?', target.id);
        db.run('DELETE FROM setup_codes WHERE user_id = ? AND used_at IS NULL', target.id);
      }
      return createSetupLink(db, federation.url, { userId: target.id, vaultId, createdBy: admin.id });
    });
    if (b.reset) await endSessionsAtPeers(federation, target.username);
    audit.record(
      admin.username,
      b.reset ? 'login.reset' : 'setup_link.created',
      target.username,
      link.vault ? `for the vault ${link.vault}` : null,
    );
    return c.json(link, 201);
  });

  /** Setup links without their codes, which exist only as hashes. */
  r.get('/admin/setup-links', (c) => {
    return c.json(
      db.all(
        `SELECT s.id, u.username, v.name AS vault, b.username AS created_by, s.created_at, s.expires_at,
           s.used_at, s.used_device
         FROM setup_codes s JOIN users u ON u.id = s.user_id LEFT JOIN vaults v ON v.id = s.vault_id
         LEFT JOIN users b ON b.id = s.created_by ORDER BY s.id DESC`,
      ),
    );
  });

  r.delete('/admin/setup-links/:id', (c) => {
    const link = db.get<{ username: string }>(
      'SELECT u.username FROM setup_codes s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.used_at IS NULL',
      param(c, 'id'),
    );
    const r = db.run('DELETE FROM setup_codes WHERE id = ? AND used_at IS NULL', param(c, 'id'));
    if (r.changes === 0) throw notFound();
    audit.record(c.get('user').username, 'setup_link.revoked', link?.username ?? null);
    return c.body(null, 204);
  });

  r.post('/admin/users/:id/disable', async (c) => {
    const userId = param(c, 'id');
    if (userId === c.get('user').id) throw conflict('cannot_disable_self');
    db.tx(() => {
      db.run("UPDATE users SET state = 'disabled' WHERE id = ?", userId);
      db.run('DELETE FROM sessions WHERE user_id = ?', userId);
    });
    // Their sessions at peers, for folders shared with them there, end too.
    const disabled = userById(db, userId);
    if (disabled && disabled.peer_id === null) await endSessionsAtPeers(federation, disabled.username);
    if (disabled) audit.record(c.get('user').username, 'account.disabled', disabled.username);
    return c.body(null, 204);
  });

  r.post('/admin/users/:id/enable', (c) => {
    const target = userById(db, param(c, 'id'));
    db.run("UPDATE users SET state = 'active' WHERE id = ?", param(c, 'id'));
    if (target) audit.record(c.get('user').username, 'account.enabled', target.username);
    return c.body(null, 204);
  });

  /** Invites without their tokens, which exist only as hashes. */
  r.get('/admin/invites', (c) => {
    return c.json(
      db.all(
        `SELECT i.id, i.label, c.username AS created_by, i.created_at, i.expires_at, u.username AS used_by, i.used_at
         FROM invites i JOIN users c ON c.id = i.created_by LEFT JOIN users u ON u.id = i.used_by
         ORDER BY i.id DESC`,
      ),
    );
  });

  return r;
}
