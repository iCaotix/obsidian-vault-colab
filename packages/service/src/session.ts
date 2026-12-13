import { type Db, inDays, now } from './db.ts';
import { randomToken, tokenHash } from './security.ts';
import type { UserRow } from './store/rows.ts';
import {
  activeSessionExpiry,
  insertSession,
  sessionWithUser,
  setClientVersion,
  touchSession,
} from './store/sessions.ts';

export const SESSION_DAYS = 90;

/**
 * The active user of a session token, or null. All API requests and all live
 * connections use this. The service extends a session in use, with a maximum of
 * one time each hour. Thus a session stays valid for SESSION_DAYS after its
 * last use.
 */
export function sessionUser(
  db: Db,
  token: string,
): { user: UserRow; sessionHash: string; clientVersion: string | null } | null {
  const hash = tokenHash(token);
  const row = sessionWithUser(db, hash);
  if (!row || row.expires_at < now()) return null;
  if (Date.parse(row.last_used_at) < Date.now() - 3_600_000) touchSession(db, hash, inDays(SESSION_DAYS));
  const { last_used_at: _, expires_at: __, client_version, ...user } = row;
  return { user, sessionHash: hash, clientVersion: client_version };
}

/** Stores the version that the device of a session sends, if it has a valid form and is new. */
export function noteClientVersion(
  db: Db,
  sessionHash: string,
  stored: string | null,
  reported: string | undefined,
): void {
  if (!reported || reported === stored || !/^[0-9A-Za-z.+-]{1,40}$/.test(reported)) return;
  setClientVersion(db, sessionHash, reported);
}

/** True if a session is still valid. This is for connections that stay open after the request that opened them. */
export function sessionActive(db: Db, sessionHash: string): boolean {
  const expires = activeSessionExpiry(db, sessionHash);
  return expires !== undefined && expires >= now();
}

/**
 * Makes a new session for a user and returns its token. The token is only in
 * this answer. The database contains its hash.
 */
export function createSession(db: Db, userId: number, deviceName: string): string {
  const token = randomToken();
  insertSession(db, tokenHash(token), userId, deviceName, inDays(SESSION_DAYS));
  return token;
}
