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
 * The active user behind a session token, or null. Used by every API request
 * and by each live connection. A session in use is extended, at most once an
 * hour, so it lasts SESSION_DAYS after its last use.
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

/** The plugin version a device reports in this header, kept per session (design doc: Status). */
export const CLIENT_VERSION_HEADER = 'x-vault-colab-version';

/** Keep the version a session's device reports, when it is a plausible one and new. */
export function noteClientVersion(
  db: Db,
  sessionHash: string,
  stored: string | null,
  reported: string | undefined,
): void {
  if (!reported || reported === stored || !/^[0-9A-Za-z.+-]{1,40}$/.test(reported)) return;
  setClientVersion(db, sessionHash, reported);
}

/** Whether a session is still valid, for connections that outlive the request that opened them. */
export function sessionActive(db: Db, sessionHash: string): boolean {
  const expires = activeSessionExpiry(db, sessionHash);
  return expires !== undefined && expires >= now();
}

/** A new session for a user: its token, which exists only in this answer and as a hash. */
export function createSession(db: Db, userId: number, deviceName: string): string {
  const token = randomToken();
  insertSession(db, tokenHash(token), userId, deviceName, inDays(SESSION_DAYS));
  return token;
}
