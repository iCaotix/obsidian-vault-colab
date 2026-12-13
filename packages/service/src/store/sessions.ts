import type { AdminSessionInfo } from '@vault-colab/shared';
import { type Db, now } from '../db.ts';
import type { UserRow } from './rows.ts';

// The sessions table: one row for each logged-in device, with only the hash of its token.

/** The user of a session, if they are active, with the times and the version of the session. */
export const sessionWithUser = (db: Db, tokenHash: string) =>
  db.get<UserRow & { last_used_at: string; expires_at: string; client_version: string | null }>(
    `SELECT u.*, s.last_used_at, s.expires_at, s.client_version FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND u.state = 'active'`,
    tokenHash,
  );

/** The time when a session of an active user expires. Undefined if there is none. */
export const activeSessionExpiry = (db: Db, tokenHash: string): string | undefined =>
  db.get<{ expires_at: string }>(
    `SELECT s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND u.state = 'active'`,
    tokenHash,
  )?.expires_at;

export const touchSession = (db: Db, tokenHash: string, expiresAt: string): void =>
  void db.run('UPDATE sessions SET last_used_at = ?, expires_at = ? WHERE token_hash = ?', now(), expiresAt, tokenHash);

export const setClientVersion = (db: Db, tokenHash: string, version: string): void =>
  void db.run('UPDATE sessions SET client_version = ? WHERE token_hash = ?', version, tokenHash);

/** Adds a new session. First deletes the expired sessions. */
export function insertSession(db: Db, tokenHash: string, userId: number, deviceName: string, expiresAt: string): void {
  db.run('DELETE FROM sessions WHERE expires_at < ?', now());
  db.run(
    'INSERT INTO sessions (token_hash, user_id, device_name, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    tokenHash,
    userId,
    deviceName,
    now(),
    now(),
    expiresAt,
  );
}

/** A session by id, with its user, to end it. */
export const sessionById = (db: Db, id: number) =>
  db.get<{ user_id: number; username: string; device_name: string }>(
    'SELECT s.user_id, u.username, s.device_name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?',
    id,
  );

/** The sessions of a user that are not expired. The last used session is first. */
export const sessionsOf = <T>(db: Db, userId: number): (T & { token_hash: string })[] =>
  db.all<T & { token_hash: string }>(
    `SELECT id, token_hash, device_name, created_at, last_used_at, expires_at FROM sessions
     WHERE user_id = ? AND expires_at >= ? ORDER BY last_used_at DESC`,
    userId,
    now(),
  );

/** All the sessions that are not expired, with their user, for the admin page. The caller sets `current`. */
export const sessionList = (db: Db) =>
  db.all<Omit<AdminSessionInfo, 'current'> & { token_hash: string }>(
    `SELECT s.id, s.token_hash, u.username, s.device_name, s.client_version, s.created_at, s.last_used_at,
       s.expires_at
     FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.expires_at >= ? ORDER BY s.last_used_at DESC`,
    now(),
  );

/** Ends one session. Returns false if there was none. */
export const deleteSession = (db: Db, id: number): boolean =>
  db.run('DELETE FROM sessions WHERE id = ?', id).changes > 0;

export const deleteSessionByHash = (db: Db, tokenHash: string): void =>
  void db.run('DELETE FROM sessions WHERE token_hash = ?', tokenHash);

/** Ends all the sessions of a user, but not `except`. */
export function deleteSessionsOf(db: Db, userId: number, except?: string): void {
  if (except === undefined) db.run('DELETE FROM sessions WHERE user_id = ?', userId);
  else db.run('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?', userId, except);
}

/** Ends the sessions of the remote users of a peer. */
export const deletePeerUsersSessions = (db: Db, peerId: number): void =>
  void db.run('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE peer_id = ?)', peerId);
