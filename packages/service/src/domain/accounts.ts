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

// Accounts (design doc: Accounts): registering with an invite, logging in
// with a password or a setup link, a user changing their own account, and
// the admin creating, changing, disabling and deleting accounts and handing
// out their invites and setup links. Each action is one function, and writes
// its one entry to the audit log; a refusal throws and writes none, except a
// failed login.

/** What the account rules work with: a subset of the routes' Deps. */
export interface AccountParts {
  db: Db;
  config: Config;
  audit: AuditLog;
  federation: Federation;
}

const INVITE_DAYS = 7;

/** Verified against when the username is unknown; never matches. */
const DUMMY_HASH = '$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

/** The address an account's commits carry when it gives none. */
const noreplyEmail = (config: Config, username: string) =>
  `${username.toLowerCase()}@users.noreply.${config.publicHost}`;

/** An account of this service's own, for the admin; 404 for a remote user or none. */
export function localAccount(db: Db, userId: number): UserRow {
  const user = userById(db, userId);
  if (!user || user.peer_id !== null) throw notFound();
  return user;
}

// --- invites and registering -----------------------------------------------------

/** An invite: its token exists only in this answer, and as a hash. */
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

/** Revoke an invite nobody used yet. */
export function revokeInvite(p: AccountParts, admin: UserRow, inviteId: number): void {
  if (!deleteOpenInvite(p.db, inviteId)) throw notFound();
  p.audit.record(admin.username, 'invite.revoked', null, `#${inviteId}`);
}

/** A new account from an invite, which it uses up. */
export async function register(p: AccountParts, b: z.infer<typeof S.RegisterBody>): Promise<UserRow> {
  const hash = tokenHash(b.invite);
  const pwHash = await hashPassword(b.password);
  const user = p.db.tx(() => {
    const invite = inviteByHash(p.db, hash);
    // used_at, not used_by: an account deleted later leaves its invite used, by no one.
    if (!invite || invite.used_at !== null || invite.expires_at < now()) {
      throw new HttpError(403, 'invalid_invite', 'the invite is unknown, used or expired');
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

// --- logging in, and sessions ----------------------------------------------------

/** A password login: a new session for the device. Rate limits are the caller's. */
export async function logIn(
  p: AccountParts,
  b: z.infer<typeof S.LoginBody>,
): Promise<{ token: string; user: UserRow }> {
  // A remote user (federation) has no password here: they log in at their own service.
  const found = activeUserByName(p.db, b.username);
  const user = found && found.peer_id === null ? found : undefined;
  // Verify against a dummy hash for unknown users so timing does not reveal them.
  // An account without a password (setup links only) has no hash to verify either.
  const ok = await verifyPassword(b.password, user?.password_hash || DUMMY_HASH);
  if (!user || !ok) {
    // An unknown name is left out: it may be a password typed into the wrong field.
    if (user) p.audit.record(null, 'login.failed', user.username, 'wrong password');
    else p.audit.record(null, 'login.failed', null, 'unknown username');
    throw new HttpError(401, 'invalid_login', 'wrong username or password');
  }
  const token = createSession(p.db, user.id, b.device_name);
  p.audit.record(user.username, 'login', b.device_name);
  return { token, user };
}

/**
 * A setup link, opened on a device: its one-time code for a session there,
 * and the vault the admin made it for, if it is still the user's.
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
    p.audit.record(null, 'login.failed', null, 'a setup link that is unknown, used or expired');
    throw new HttpError(403, 'invalid_setup_code', 'the setup link is unknown, used or expired');
  }
  const user = userById(p.db, taken.row.user_id)!;
  p.audit.record(user.username, 'login.setup_link', b.device_name);
  const vault = taken.row.vault_id === null ? undefined : vaultOf(p.db, taken.row.vault_id, user.id);
  return { token: taken.token, user, vaultId: vault?.id ?? null };
}

/** End a session, e.g. of a lost device: with `own`, only one of the actor's. */
export function endSession(p: AccountParts, actor: UserRow, sessionId: number, scope: 'own' | 'any'): void {
  const ended = sessionById(p.db, sessionId);
  if (!ended || (scope === 'own' && ended.user_id !== actor.id) || !deleteSession(p.db, sessionId)) {
    throw notFound();
  }
  // The device may have made a setup link, which would log it in again.
  deleteOpenOwnSetupCodesOf(p.db, ended.user_id);
  p.audit.record(actor.username, 'session.ended', ended.username, ended.device_name);
}

/**
 * A setup link for another device of the user's own, made in the plugin's Add
 * a device: for OWN_SETUP_MINUTES, and naming the vault the device takes. It
 * revokes the ones the user made before and did not use, so only the QR code
 * shown last works.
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

// --- one's own account -----------------------------------------------------------

/**
 * A user changes their own author name, email or password. A new password
 * is how a lost device is shut out: every other session ends, here and at
 * peers, and their sockets close (accessChanged). An account without a
 * password (setup links only) sets its first one without the current one.
 */
export async function changeOwnAccount(
  p: AccountParts,
  user: UserRow,
  sessionHash: string,
  b: z.infer<typeof S.PatchMeBody>,
): Promise<UserRow> {
  if (b.password) {
    if (user.password_hash !== '' && !(await verifyPassword(b.password.current, user.password_hash))) {
      throw forbidden('wrong current password');
    }
    const hash = await hashPassword(b.password.new);
    p.db.tx(() => {
      setPassword(p.db, user.id, hash);
      deleteSessionsOf(p.db, user.id, sessionHash);
      // Nor does a link the lost device made just before log it in again.
      deleteOpenOwnSetupCodesOf(p.db, user.id);
    });
    if (user.peer_id === null) await endSessionsAtPeers(p.federation, user.username);
    p.audit.record(user.username, 'account.password_changed', user.username, 'every other session ended');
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
 * An account made by the admin: no password, and a setup link for its first
 * device instead; with a first vault, which the link names.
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

/** Change an account: author name and email, admin or not. Never the username, by which peers know it. */
export function changeAccount(
  p: AccountParts,
  admin: UserRow,
  target: UserRow,
  b: z.infer<typeof S.PatchUserBody>,
): UserRow {
  // The admin making the change stays one, so the service always keeps an admin.
  if (b.is_admin === false && target.id === admin.id) {
    throw conflict('cannot_demote_self', 'another admin can take your role');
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
    changed.push(b.is_admin ? 'made admin' : 'no longer admin');
  }
  if (changed.length > 0) p.audit.record(admin.username, 'account.changed', target.username, changed.join(', '));
  return userById(p.db, target.id)!;
}

/**
 * Delete an account: a disabled one of this service, never the admin's own.
 * Refused while anything would be left without it: a repo it alone owns,
 * shares it offered that are still open, folders from users of peers. It
 * takes the account's vaults, ownerships and the shares to it; the audit
 * log keeps its name.
 */
export function deleteAccount(p: AccountParts, admin: UserRow, target: UserRow): void {
  if (target.id === admin.id) throw conflict('cannot_delete_self');
  if (target.state !== 'disabled') throw conflict('account_active', 'disable the account first');
  const alone = soleOwnedCount(p.db, target.id);
  if (alone > 0) {
    throw conflict('only_owner', `the account is the only owner of ${alone} repo(s): add an owner or disconnect them`);
  }
  const offered = openSharesBy(p.db, target.id);
  if (offered > 0) {
    throw conflict('open_shares', `the account shared ${offered} folder(s) still open: another owner stops them`);
  }
  const remote = openOfferCountTo(p.db, target.id);
  if (remote > 0) {
    throw conflict('remote_shares', `users of peers share ${remote} folder(s) with the account: they stop them`);
  }
  p.db.tx(() => deleteUser(p.db, target.id));
  p.audit.record(admin.username, 'account.deleted', target.username);
}

/**
 * Another setup link for an account: one more device. With `reset`, the
 * account's login starts over: every session ends, here and at peers, the
 * password is cleared, and open setup links stop working.
 */
export async function newSetupLink(
  p: AccountParts,
  admin: UserRow,
  target: UserRow,
  b: z.infer<typeof S.SetupLinkBody>,
): Promise<SetupLinkInfo> {
  if (target.state !== 'active') throw conflict('account_disabled', 'enable the account first');
  if (b.reset && target.id === admin.id) throw conflict('cannot_reset_self', 'change your own password instead');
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

/** Revoke a setup link nobody used yet. */
export function revokeSetupLink(p: AccountParts, admin: UserRow, linkId: number): void {
  const username = openSetupCodeUser(p.db, linkId);
  if (!deleteOpenSetupCode(p.db, linkId)) throw notFound();
  p.audit.record(admin.username, 'setup_link.revoked', username ?? null);
}

/** Disable an account: its sessions end, here and, for one of this service's own, at peers. */
export async function disableAccount(p: AccountParts, admin: UserRow, userId: number): Promise<void> {
  if (userId === admin.id) throw conflict('cannot_disable_self');
  p.db.tx(() => {
    setUserState(p.db, userId, 'disabled');
    deleteSessionsOf(p.db, userId);
  });
  // Their sessions at peers, for folders shared with them there, end too.
  const disabled = userById(p.db, userId);
  if (disabled && disabled.peer_id === null) await endSessionsAtPeers(p.federation, disabled.username);
  if (disabled) p.audit.record(admin.username, 'account.disabled', disabled.username);
}

export function enableAccount(p: AccountParts, admin: UserRow, userId: number): void {
  const target = userById(p.db, userId);
  setUserState(p.db, userId, 'active');
  if (target) p.audit.record(admin.username, 'account.enabled', target.username);
}
