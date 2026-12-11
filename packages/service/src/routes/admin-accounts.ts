import { Hono } from 'hono';
import { inDays } from '../db.ts';
import { conflict, notFound } from '../errors.ts';
import { endSessionsAtPeers } from '../federation/sessions.ts';
import { adminOnly, body, type Deps, type Env, optionalBody, param, userInfo } from '../http/context.ts';
import * as S from '../http/schemas.ts';
import { randomToken, tokenHash } from '../security.ts';
import { createSetupLink } from '../setup.ts';
import { deleteOpenInvite, insertInvite, inviteList } from '../store/invites.ts';
import { openOfferCountTo } from '../store/offers.ts';
import { soleOwnedCount } from '../store/owners.ts';
import { deleteSessionsOf } from '../store/sessions.ts';
import { deleteOpenSetupCode, deleteOpenSetupCodesOf, openSetupCodeUser, setupCodeList } from '../store/setup-codes.ts';
import { openSharesBy } from '../store/shares.ts';
import {
  deleteUser,
  insertUser,
  setAdmin,
  setAuthorEmail,
  setAuthorName,
  setPassword,
  setUserState,
  userById,
  userByName,
  userList,
} from '../store/users.ts';
import { insertVault, vaultOf } from '../store/vaults.ts';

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
    const inviteId = insertInvite(db, tokenHash(token), c.get('user').id, expires, label || null);
    audit.record(c.get('user').username, 'invite.created', label || null, `#${inviteId}`);
    return c.json({ id: String(inviteId), token, expires_at: expires }, 201);
  });

  r.delete('/invites/:id', adminOnly, (c) => {
    if (!deleteOpenInvite(db, param(c, 'id'))) throw notFound();
    audit.record(c.get('user').username, 'invite.revoked', null, `#${param(c, 'id')}`);
    return c.body(null, 204);
  });

  r.get('/admin/users', (c) => {
    return c.json(userList(db));
  });

  /**
   * An account made by the admin: no password, and a setup link for its first
   * device instead; with a first vault, which the link names.
   */
  r.post('/admin/users', async (c) => {
    const admin = c.get('user');
    const b = await body(c, S.CreateUserBody);
    const link = db.tx(() => {
      if (userByName(db, b.username)) throw conflict('username_taken');
      const userId = insertUser(db, {
        username: b.username,
        passwordHash: '',
        authorName: b.author_name,
        authorEmail: b.author_email ?? `${b.username.toLowerCase()}@users.noreply.${config.publicHost}`,
        isAdmin: b.is_admin === true,
        invitedBy: admin.id,
      });
      const vaultId = b.vault ? insertVault(db, userId, b.vault) : null;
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
      setAuthorName(db, target.id, b.author_name);
      changed.push(`name ${b.author_name}`);
    }
    if (b.author_email !== undefined && b.author_email !== target.author_email) {
      setAuthorEmail(db, target.id, b.author_email);
      changed.push(`email ${b.author_email}`);
    }
    if (b.is_admin !== undefined && (b.is_admin ? 1 : 0) !== target.is_admin) {
      setAdmin(db, target.id, b.is_admin);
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
    const alone = soleOwnedCount(db, target.id);
    if (alone > 0) {
      throw conflict(
        'only_owner',
        `the account is the only owner of ${alone} repo(s): add an owner or disconnect them`,
      );
    }
    const offered = openSharesBy(db, target.id);
    if (offered > 0) {
      throw conflict('open_shares', `the account shared ${offered} folder(s) still open: another owner stops them`);
    }
    const remote = openOfferCountTo(db, target.id);
    if (remote > 0) {
      throw conflict('remote_shares', `users of peers share ${remote} folder(s) with the account: they stop them`);
    }
    db.tx(() => deleteUser(db, target.id));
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
    if (vaultId !== null && !vaultOf(db, vaultId, target.id)) {
      throw notFound('vault_not_found');
    }
    const link = db.tx(() => {
      if (b.reset) {
        setPassword(db, target.id, '');
        deleteSessionsOf(db, target.id);
        deleteOpenSetupCodesOf(db, target.id);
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
    return c.json(setupCodeList(db));
  });

  r.delete('/admin/setup-links/:id', (c) => {
    const username = openSetupCodeUser(db, param(c, 'id'));
    if (!deleteOpenSetupCode(db, param(c, 'id'))) throw notFound();
    audit.record(c.get('user').username, 'setup_link.revoked', username ?? null);
    return c.body(null, 204);
  });

  r.post('/admin/users/:id/disable', async (c) => {
    const userId = param(c, 'id');
    if (userId === c.get('user').id) throw conflict('cannot_disable_self');
    db.tx(() => {
      setUserState(db, userId, 'disabled');
      deleteSessionsOf(db, userId);
    });
    // Their sessions at peers, for folders shared with them there, end too.
    const disabled = userById(db, userId);
    if (disabled && disabled.peer_id === null) await endSessionsAtPeers(federation, disabled.username);
    if (disabled) audit.record(c.get('user').username, 'account.disabled', disabled.username);
    return c.body(null, 204);
  });

  r.post('/admin/users/:id/enable', (c) => {
    const target = userById(db, param(c, 'id'));
    setUserState(db, param(c, 'id'), 'active');
    if (target) audit.record(c.get('user').username, 'account.enabled', target.username);
    return c.body(null, 204);
  });

  /** Invites without their tokens, which exist only as hashes. */
  r.get('/admin/invites', (c) => {
    return c.json(inviteList(db));
  });

  return r;
}
