import type { SetupLinkInfo } from '@vault-colab/shared';
import type { z } from 'zod';
import type { Config } from '../config.ts';
import { type Db, inDays, inMinutes, now } from '../db.ts';
import { conflict, forbidden, HttpError, notFound } from '../errors.ts';
import type { Federation } from '../federation/peering.ts';
import { endSessionsAtPeers } from '../federation/sessions.ts';
import type * as S from '../http/schemas.ts';
import { hashPassword, randomToken, tokenHash, verifyPassword } from '../security.ts';
import { createSession } from '../session.ts';
import { createSetupLink, OWN_SETUP_MINUTES, takeSetupCode } from '../setup.ts';
import type { AuditLog } from '../store/audit.ts';
import { deleteOpenInvite, insertInvite, inviteByHash, markInviteUsed } from '../store/invites.ts';
import { openOfferCountTo } from '../store/offers.ts';
import { soleOwnedCount } from '../store/owners.ts';
import type { UserRow } from '../store/rows.ts';
import { deleteSession, deleteSessionsOf, sessionById } from '../store/sessions.ts';
import {
  deleteOpenOwnSetupCodesOf,
  deleteOpenSetupCode,
  deleteOpenSetupCodesOf,
  openSetupCodeUser,
} from '../store/setup-codes.ts';
import { openSharesBy } from '../store/shares.ts';
import {
  activeUserByName,
  deleteUser,
  insertUser,
  setAdmin,
  setAuthorEmail,
  setAuthorName,
  setPassword,
  setUserState,
  userById,
  userByName,
} from '../store/users.ts';
import { insertVault, vaultOf } from '../store/vaults.ts';

// Accounts (design doc: Accounts). A user registers with an invite, logs in
// with a password or a setup link, and changes their own account. The admin
// makes, changes, disables and deletes accounts, and makes invites and setup
// links for them. Each action is one function and writes one entry to the audit
// log. A rejected action throws and writes no entry. The only exception is a
// login that was not successful.

/** The objects that the account rules use: a subset of the Deps of the routes. */
export interface AccountParts {
  db: Db;
  config: Config;
  audit: AuditLog;
  federation: Federation;
}

const INVITE_DAYS = 7;

/** The hash for the verification when the username is not known. It never matches. */
const DUMMY_HASH = '$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

/** The email address in the commits of an account that has no address. */
const noreplyEmail = (config: Config, username: string) =>
  `${username.toLowerCase()}@users.noreply.${config.publicHost}`;

/** An account of this service, for the admin. 404 for a remote user, or if there is no account. */
export function localAccount(db: Db, userId: number): UserRow {
  const user = userById(db, userId);
  if (!user || user.peer_id !== null) throw notFound();
  return user;
}

// --- invites and registration ----------------------------------------------------

/** Makes an invite. Its token is only in this answer, and the database contains its hash. */
export function createInvite(
  p: AccountParts,
  admin: UserRow,
  label: string | null,
): { id: string; token: string; expires_at: string } {
  const token = randomToken(24);
  const expires = inDays(INVITE_DAYS);
  const id = insertInvite(p.db, tokenHash(token), admin.id, expires, label);
  p.audit.record(admin.username, 'invite.created', label, `#${id}`);
  return { id: String(id), token, expires_at: expires };
}

/** Revoke an invite that is not used. */
export function revokeInvite(p: AccountParts, admin: UserRow, inviteId: number): void {
  if (!deleteOpenInvite(p.db, inviteId)) throw notFound();
  p.audit.record(admin.username, 'invite.revoked', null, `#${inviteId}`);
}

/** Makes a new account from an invite. The invite is then used. */
export async function register(p: AccountParts, b: z.infer<typeof S.RegisterBody>): Promise<UserRow> {
  const hash = tokenHash(b.invite);
  const pwHash = await hashPassword(b.password);
  const user = p.db.tx(() => {
    const invite = inviteByHash(p.db, hash);
    // Use used_at and not used_by. If an account is deleted later, its invite stays used, but without a user.
    if (!invite || invite.used_at !== null || invite.expires_at < now()) {
      throw new HttpError(403, 'invalid_invite', 'the invite is not known, used or expired');
    }
    if (userByName(p.db, b.username)) throw conflict('username_taken');
    const userId = insertUser(p.db, {
      username: b.username,
      passwordHash: pwHash,
      authorName: b.author_name,
      authorEmail: b.author_email ?? noreplyEmail(p.config, b.username),
      invitedBy: invite.created_by,
    });
    markInviteUsed(p.db, invite.id, userId);
    return userById(p.db, userId)!;
  });
  p.audit.record(user.username, 'account.registered', user.username, 'with an invite');
  return user;
}

// --- login and sessions ----------------------------------------------------------

/** A login with a password: makes a new session for the device. The caller applies the rate limits. */
export async function logIn(
  p: AccountParts,
  b: z.infer<typeof S.LoginBody>,
): Promise<{ token: string; user: UserRow }> {
  // A remote user (federation) has no password here. They log in at their own service.
  const found = activeUserByName(p.db, b.username);
  const user = found && found.peer_id === null ? found : undefined;
  // For an unknown user, verify against a dummy hash. Thus the response time
  // does not show that the user is unknown. An account without a password (only
  // setup links) also has no hash.
  const ok = await verifyPassword(b.password, user?.password_hash || DUMMY_HASH);
  if (!user || !ok) {
    // Do not record an unknown name, because it can be a password in the incorrect field.
    if (user) p.audit.record(null, 'login.failed', user.username, 'incorrect password');
    else p.audit.record(null, 'login.failed', null, 'unknown username');
    throw new HttpError(401, 'invalid_login', 'incorrect username or password');
  }
  const token = createSession(p.db, user.id, b.device_name);
  p.audit.record(user.username, 'login', b.device_name);
  return { token, user };
}

/**
 * A setup link that opened on a device. Exchanges its one-time code for a
 * session there, and gives the vault that the admin selected, if it still
 * belongs to the user.
 */
export function logInWithSetupLink(
  p: AccountParts,
  b: z.infer<typeof S.SetupBody>,
): { token: string; user: UserRow; vaultId: number | null } {
  const taken = p.db.tx(() => {
    const row = takeSetupCode(p.db, b.code, b.device_name);
    return row ? { row, token: createSession(p.db, row.user_id, b.device_name) } : null;
  });
  if (!taken) {
    p.audit.record(null, 'login.failed', null, 'a setup link that is not known, used or expired');
    throw new HttpError(403, 'invalid_setup_code', 'the setup link is not known, used or expired');
  }
  const user = userById(p.db, taken.row.user_id)!;
  p.audit.record(user.username, 'login.setup_link', b.device_name);
  const vault = taken.row.vault_id === null ? undefined : vaultOf(p.db, taken.row.vault_id, user.id);
  return { token: taken.token, user, vaultId: vault?.id ?? null };
}

/** Ends a session, for example of a lost device. With `own`, only a session of the actor. */
export function endSession(p: AccountParts, actor: UserRow, sessionId: number, scope: 'own' | 'any'): void {
  const ended = sessionById(p.db, sessionId);
  if (!ended || (scope === 'own' && ended.user_id !== actor.id) || !deleteSession(p.db, sessionId)) {
    throw notFound();
  }
  // The device can have an open setup link, and that link can log it in again.
  deleteOpenOwnSetupCodesOf(p.db, ended.user_id);
  p.audit.record(actor.username, 'session.ended', ended.username, ended.device_name);
}

/**
 * Makes a setup link for a second device of the user, from Add a device in the
 * plugin. It is valid for OWN_SETUP_MINUTES and contains the vault for the
 * device. It revokes the earlier links of the user that are not used. Thus only
 * the last QR code operates.
 */
export function ownSetupLink(p: AccountParts, user: UserRow, b: z.infer<typeof S.OwnSetupLinkBody>): SetupLinkInfo {
  const vaultId = b.vault_id ?? null;
  if (vaultId !== null && !vaultOf(p.db, vaultId, user.id)) throw notFound('vault_not_found');
  const link = p.db.tx(() => {
    deleteOpenOwnSetupCodesOf(p.db, user.id);
    return createSetupLink(p.db, p.federation.url, {
      userId: user.id,
      vaultId,
      createdBy: user.id,
      expiresAt: inMinutes(OWN_SETUP_MINUTES),
    });
  });
  const detail = link.vault ? `for a device of their own, the vault ${link.vault}` : 'for a device of their own';
  p.audit.record(user.username, 'setup_link.created', user.username, detail);
  return link;
}

// --- the user's own account ------------------------------------------------------

/**
 * A user changes their own author name, email or password. To remove the access
 * of a lost device, the user sets a new password. All the other sessions then
 * end, here and at peers, and their sockets close (accessChanged). An account
 * without a password (only setup links) sets its first password without the
 * current one.
 */
export async function changeOwnAccount(
  p: AccountParts,
  user: UserRow,
  sessionHash: string,
  b: z.infer<typeof S.PatchMeBody>,
): Promise<UserRow> {
  if (b.password) {
    if (user.password_hash !== '' && !(await verifyPassword(b.password.current, user.password_hash))) {
      throw forbidden('incorrect current password');
    }
    const hash = await hashPassword(b.password.new);
    p.db.tx(() => {
      setPassword(p.db, user.id, hash);
      deleteSessionsOf(p.db, user.id, sessionHash);
      // A link that the lost device made immediately before also cannot log it in again.
      deleteOpenOwnSetupCodesOf(p.db, user.id);
    });
    if (user.peer_id === null) await endSessionsAtPeers(p.federation, user.username);
    p.audit.record(user.username, 'account.password_changed', user.username, 'all other sessions ended');
  }
  if (b.author_name) setAuthorName(p.db, user.id, b.author_name);
  if (b.author_email) setAuthorEmail(p.db, user.id, b.author_email);
  if (b.author_name || b.author_email) {
    const changed = [b.author_name ? `name ${b.author_name}` : null, b.author_email ? `email ${b.author_email}` : null];
    p.audit.record(user.username, 'account.changed', user.username, changed.filter(Boolean).join(', '));
  }
  return userById(p.db, user.id)!;
}

// --- the admin's accounts --------------------------------------------------------

/**
 * The admin makes an account. It has no password, but a setup link for its
 * first device. If there is a first vault, the link contains it.
 */
export function createAccount(p: AccountParts, admin: UserRow, b: z.infer<typeof S.CreateUserBody>): SetupLinkInfo {
  const link = p.db.tx(() => {
    if (userByName(p.db, b.username)) throw conflict('username_taken');
    const userId = insertUser(p.db, {
      username: b.username,
      passwordHash: '',
      authorName: b.author_name,
      authorEmail: b.author_email ?? noreplyEmail(p.config, b.username),
      isAdmin: b.is_admin === true,
      invitedBy: admin.id,
    });
    const vaultId = b.vault ? insertVault(p.db, userId, b.vault) : null;
    return createSetupLink(p.db, p.federation.url, { userId, vaultId, createdBy: admin.id });
  });
  const made = [b.is_admin ? 'an admin' : null, b.vault ? `first vault ${b.vault}` : null].filter(Boolean);
  p.audit.record(admin.username, 'account.created', b.username, made.join(', ') || null);
  return link;
}

/**
 * Changes an account: the author name, the email and the admin role. It never
 * changes the username, because peers use it to identify the account.
 */
export function changeAccount(
  p: AccountParts,
  admin: UserRow,
  target: UserRow,
  b: z.infer<typeof S.PatchUserBody>,
): UserRow {
  // The admin who makes the change stays an admin. Thus the service always has an admin.
  if (b.is_admin === false && target.id === admin.id) {
    throw conflict('cannot_demote_self', 'a different admin can remove your role');
  }
  const changed: string[] = [];
  if (b.author_name !== undefined && b.author_name !== target.author_name) {
    setAuthorName(p.db, target.id, b.author_name);
    changed.push(`name ${b.author_name}`);
  }
  if (b.author_email !== undefined && b.author_email !== target.author_email) {
    setAuthorEmail(p.db, target.id, b.author_email);
    changed.push(`email ${b.author_email}`);
  }
  if (b.is_admin !== undefined && (b.is_admin ? 1 : 0) !== target.is_admin) {
    setAdmin(p.db, target.id, b.is_admin);
    changed.push(b.is_admin ? 'is now an admin' : 'is not an admin now');
  }
  if (changed.length > 0) p.audit.record(admin.username, 'account.changed', target.username, changed.join(', '));
  return userById(p.db, target.id)!;
}

/**
 * Deletes an account. It must be a disabled account of this service, and never
 * the account of the admin who does this. The service rejects the deletion
 * while one of these items depends on the account: a repo with no other owner,
 * open shares that it offered, or folders from users of peers. The deletion
 * includes the vaults of the account, its ownerships and the shares to it. The
 * audit log keeps its name.
 */
export function deleteAccount(p: AccountParts, admin: UserRow, target: UserRow): void {
  if (target.id === admin.id) throw conflict('cannot_delete_self');
  if (target.state !== 'disabled') throw conflict('account_active', 'first, disable the account');
  const alone = soleOwnedCount(p.db, target.id);
  if (alone > 0) {
    throw conflict('only_owner', `the account is the only owner of ${alone} repo(s). Add an owner or disconnect them`);
  }
  const offered = openSharesBy(p.db, target.id);
  if (offered > 0) {
    throw conflict(
      'open_shares',
      `the account shared ${offered} folder(s) that are still open. A different owner must stop these shares`,
    );
  }
  const remote = openOfferCountTo(p.db, target.id);
  if (remote > 0) {
    throw conflict(
      'remote_shares',
      `users of peers share ${remote} folder(s) with the account. They must stop these shares`,
    );
  }
  p.db.tx(() => deleteUser(p.db, target.id));
  p.audit.record(admin.username, 'account.deleted', target.username);
}

/**
 * Makes a new setup link for an account, for one more device. With `reset`, the
 * login of the account starts again: all its sessions end, here and at peers,
 * its password is deleted, and its open setup links are revoked.
 */
export async function newSetupLink(
  p: AccountParts,
  admin: UserRow,
  target: UserRow,
  b: z.infer<typeof S.SetupLinkBody>,
): Promise<SetupLinkInfo> {
  if (target.state !== 'active') throw conflict('account_disabled', 'first, enable the account');
  if (b.reset && target.id === admin.id) throw conflict('cannot_reset_self', 'change your own password');
  const vaultId = b.vault_id ?? null;
  if (vaultId !== null && !vaultOf(p.db, vaultId, target.id)) throw notFound('vault_not_found');
  const link = p.db.tx(() => {
    if (b.reset) {
      setPassword(p.db, target.id, '');
      deleteSessionsOf(p.db, target.id);
      deleteOpenSetupCodesOf(p.db, target.id);
    }
    return createSetupLink(p.db, p.federation.url, { userId: target.id, vaultId, createdBy: admin.id });
  });
  if (b.reset) await endSessionsAtPeers(p.federation, target.username);
  p.audit.record(
    admin.username,
    b.reset ? 'login.reset' : 'setup_link.created',
    target.username,
    link.vault ? `for the vault ${link.vault}` : null,
  );
  return link;
}

/** Revoke a setup link that is not used. */
export function revokeSetupLink(p: AccountParts, admin: UserRow, linkId: number): void {
  const username = openSetupCodeUser(p.db, linkId);
  if (!deleteOpenSetupCode(p.db, linkId)) throw notFound();
  p.audit.record(admin.username, 'setup_link.revoked', username ?? null);
}

/** Disables an account. Its sessions end here. For an account of this service, they also end at peers. */
export async function disableAccount(p: AccountParts, admin: UserRow, userId: number): Promise<void> {
  if (userId === admin.id) throw conflict('cannot_disable_self');
  p.db.tx(() => {
    setUserState(p.db, userId, 'disabled');
    deleteSessionsOf(p.db, userId);
  });
  // The sessions of the user at peers, for folders that are shared with them there, also end.
  const disabled = userById(p.db, userId);
  if (disabled && disabled.peer_id === null) await endSessionsAtPeers(p.federation, disabled.username);
  if (disabled) p.audit.record(admin.username, 'account.disabled', disabled.username);
}

export function enableAccount(p: AccountParts, admin: UserRow, userId: number): void {
  const target = userById(p.db, userId);
  setUserState(p.db, userId, 'active');
  if (target) p.audit.record(admin.username, 'account.enabled', target.username);
}
