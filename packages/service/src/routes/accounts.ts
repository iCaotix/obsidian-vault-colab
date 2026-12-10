import {
  LIMITS,
  type MeResponse,
  type OfferedShareInfo,
  type OwnedShareInfo,
  type SessionInfo,
  type SetupResponse,
  type VaultInfo,
} from '@vault-colab/shared';
import { Hono } from 'hono';
import { now } from '../db.ts';
import { mountsOf } from '../domain/vaults.ts';
import { conflict, forbidden, HttpError, notFound } from '../errors.ts';
import { endSessionsAtPeers } from '../federation/sessions.ts';
import { remoteOffersOf } from '../federation/shares.ts';
import { body, type Deps, type Env, param, userInfo } from '../http/context.ts';
import * as S from '../http/schemas.ts';
import type { RepoRow } from '../repos.ts';
import { hashPassword, tokenHash, verifyPassword } from '../security.ts';
import { createSession } from '../session.ts';
import { takeSetupCode } from '../setup.ts';
import type { ShareRow, VaultRow } from '../store/rows.ts';
import { activeUserByName, userById } from '../store/users.ts';

// Accounts and sessions (design doc: Accounts): registering with an invite,
// logging in with a password or a setup link, and what a logged-in user
// does with their own account.

/** Verified against when the username is unknown; never matches. */
const DUMMY_HASH = '$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

/** What PATCH /me changed of the author, for the audit log. */
function authorChange(b: { author_name?: string | undefined; author_email?: string | undefined }): string {
  return [b.author_name ? `name ${b.author_name}` : null, b.author_email ? `email ${b.author_email}` : null]
    .filter(Boolean)
    .join(', ');
}

/** Before the session check: registering, logging in, and setup links. */
export function publicAccountRoutes(deps: Deps) {
  const r = new Hono<Env>();
  const { db, config, audit, rate } = deps;

  r.post('/register', async (c) => {
    rate.byAddress(c);
    const b = await body(c, S.RegisterBody);
    const hash = tokenHash(b.invite);
    const pwHash = await hashPassword(b.password);
    const user = db.tx(() => {
      const invite = db.get<{ id: number; created_by: number; expires_at: string; used_at: string | null }>(
        'SELECT * FROM invites WHERE token_hash = ?',
        hash,
      );
      // used_at, not used_by: an account deleted later leaves its invite used, by no one.
      if (!invite || invite.used_at !== null || invite.expires_at < now()) {
        throw new HttpError(403, 'invalid_invite', 'the invite is unknown, used or expired');
      }
      if (db.get('SELECT 1 AS x FROM users WHERE username = ?', b.username)) throw conflict('username_taken');
      const { id: userId } = db.run(
        'INSERT INTO users (username, password_hash, author_name, author_email, invited_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        b.username,
        pwHash,
        b.author_name,
        b.author_email ?? `${b.username.toLowerCase()}@users.noreply.${config.publicHost}`,
        invite.created_by,
        now(),
      );
      db.run('UPDATE invites SET used_by = ?, used_at = ? WHERE id = ?', userId, now(), invite.id);
      return userById(db, userId)!;
    });
    audit.record(user.username, 'account.registered', user.username, 'with an invite');
    return c.json(userInfo(user), 201);
  });

  r.post('/login', async (c) => {
    rate.byAddress(c);
    const b = await body(c, S.LoginBody);
    rate.byName(b.username);
    // A remote user (federation) has no password here: they log in at their own service.
    const found = activeUserByName(db, b.username);
    const user = found && found.peer_id === null ? found : undefined;
    // Verify against a dummy hash for unknown users so timing does not reveal them.
    const ok = await verifyPassword(b.password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !ok) {
      // An unknown name is left out: it may be a password typed into the wrong field.
      if (user) audit.record(null, 'login.failed', user.username, 'wrong password');
      else audit.record(null, 'login.failed', null, 'unknown username');
      throw new HttpError(401, 'invalid_login', 'wrong username or password');
    }
    const token = createSession(db, user.id, b.device_name);
    audit.record(user.username, 'login', b.device_name);
    return c.json({ token, user: userInfo(user) });
  });

  /**
   * A setup link, opened on a device: its one-time code for a session there,
   * and the vault the admin made it for (design doc: Accounts, setup links).
   */
  r.post('/setup', async (c) => {
    rate.byAddress(c);
    const b = await body(c, S.SetupBody);
    const taken = db.tx(() => {
      const row = takeSetupCode(db, b.code, b.device_name);
      return row ? { row, token: createSession(db, row.user_id, b.device_name) } : null;
    });
    if (!taken) {
      audit.record(null, 'login.failed', null, 'a setup link that is unknown, used or expired');
      throw new HttpError(403, 'invalid_setup_code', 'the setup link is unknown, used or expired');
    }
    const user = userById(db, taken.row.user_id)!;
    audit.record(user.username, 'login.setup_link', b.device_name);
    const vault =
      taken.row.vault_id === null
        ? undefined
        : db.get<{ id: number }>('SELECT id FROM vaults WHERE id = ? AND user_id = ?', taken.row.vault_id, user.id);
    return c.json({ token: taken.token, user: userInfo(user), vault_id: vault?.id ?? null } satisfies SetupResponse);
  });

  return r;
}

/** After it: the user's own account, sessions and vaults. */
export function accountRoutes(deps: Deps) {
  const r = new Hono<Env>();
  const { db, config, repos, audit, federation } = deps;

  r.post('/logout', (c) => {
    db.run('DELETE FROM sessions WHERE token_hash = ?', c.get('sessionHash'));
    return c.body(null, 204);
  });

  r.get('/sessions', (c) => {
    const sessions = db
      .all<Omit<SessionInfo, 'current'> & { token_hash: string }>(
        `SELECT id, token_hash, device_name, created_at, last_used_at, expires_at FROM sessions
         WHERE user_id = ? AND expires_at >= ? ORDER BY last_used_at DESC`,
        c.get('user').id,
        now(),
      )
      .map(({ token_hash, ...s }): SessionInfo => ({ ...s, current: token_hash === c.get('sessionHash') }));
    return c.json(sessions);
  });

  /** End one of my sessions, e.g. of a lost device; ending the current one is a logout. */
  r.delete('/sessions/:id', (c) => {
    const user = c.get('user');
    const ended = db.get<{ device_name: string }>(
      'SELECT device_name FROM sessions WHERE id = ? AND user_id = ?',
      param(c, 'id'),
      user.id,
    );
    const r = db.run('DELETE FROM sessions WHERE id = ? AND user_id = ?', param(c, 'id'), user.id);
    if (r.changes === 0) throw notFound();
    audit.record(user.username, 'session.ended', user.username, ended?.device_name ?? null);
    return c.body(null, 204);
  });

  r.get('/me', (c) => {
    const user = c.get('user');
    const vaults: VaultInfo[] = db
      .all<VaultRow>('SELECT * FROM vaults WHERE user_id = ? ORDER BY name', user.id)
      .map((v) => ({ id: v.id, name: v.name, mounts: mountsOf(db, repos, v.id) }));
    const repoRows = db.all<RepoRow>(
      'SELECT r.* FROM repos r JOIN repo_owners o ON o.repo_id = r.id WHERE o.user_id = ? ORDER BY r.id',
      user.id,
    );
    const owned: OwnedShareInfo[] = db
      .all<ShareRow & { recipient: string }>(
        `SELECT s.*, u.username AS recipient FROM shares s
         JOIN repo_owners o ON o.repo_id = s.repo_id AND o.user_id = ?
         JOIN users u ON u.id = s.recipient_id
         WHERE s.state != 'revoked' ORDER BY s.id`,
        user.id,
      )
      .map((s) => ({
        id: s.id,
        repo_id: s.repo_id,
        path: s.path,
        recipient: s.recipient,
        mode: s.mode,
        state: s.state,
      }));
    const offered: OfferedShareInfo[] = db
      .all<ShareRow & { shared_by: string }>(
        `SELECT s.*, u.username AS shared_by FROM shares s JOIN users u ON u.id = s.created_by
         WHERE s.recipient_id = ? AND s.state IN ('offered', 'active', 'broken') ORDER BY s.id`,
        user.id,
      )
      .map((s) => ({
        id: s.id,
        shared_by: s.shared_by,
        folder_name: s.path.slice(0, -1).split('/').pop() ?? s.path,
        mode: s.mode,
        state: s.state,
      }));
    const me: MeResponse = {
      limits: {
        max_file_bytes: config.maxFileBytes,
        max_commit_bytes: LIMITS.maxCommitBytes,
        max_changes_per_commit: LIMITS.maxChangesPerCommit,
      },
      user: userInfo(user),
      vaults,
      repos: repoRows.map((r) => repos.info(r)),
      shares_owned: owned,
      shares_offered: offered,
      remote_offers: remoteOffersOf(db, user.id),
    };
    return c.json(me);
  });

  r.patch('/me', async (c) => {
    const user = c.get('user');
    const b = await body(c, S.PatchMeBody);
    if (b.password) {
      // An account without a password (setup links only) sets its first one without it.
      if (user.password_hash !== '' && !(await verifyPassword(b.password.current, user.password_hash))) {
        throw forbidden('wrong current password');
      }
      const hash = await hashPassword(b.password.new);
      // A new password is how a lost device is shut out: every other session
      // ends, here and at peers, and their sockets close (accessChanged).
      db.tx(() => {
        db.run('UPDATE users SET password_hash = ? WHERE id = ?', hash, user.id);
        db.run('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?', user.id, c.get('sessionHash'));
      });
      if (user.peer_id === null) await endSessionsAtPeers(federation, user.username);
      audit.record(user.username, 'account.password_changed', user.username, 'every other session ended');
    }
    if (b.author_name) db.run('UPDATE users SET author_name = ? WHERE id = ?', b.author_name, user.id);
    if (b.author_email) db.run('UPDATE users SET author_email = ? WHERE id = ?', b.author_email, user.id);
    if (b.author_name || b.author_email) {
      audit.record(user.username, 'account.changed', user.username, authorChange(b));
    }
    return c.json(userInfo(userById(db, user.id)!));
  });

  return r;
}
