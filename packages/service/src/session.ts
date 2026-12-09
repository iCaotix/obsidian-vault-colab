import { type Db, inDays, now } from './db.ts';
import { randomToken, tokenHash } from './security.ts';

export interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  author_name: string;
  author_email: string;
  is_admin: number;
  state: 'active' | 'disabled';
  /** Federation: the peer a remote user belongs to; null for this service's own users. */
  peer_id: number | null;
}

export const SESSION_DAYS = 90;

/**
 * The active user behind a session token, or null. Used by every API request
 * and by each live connection. A session in use is extended, at most once an
 * hour, so it lasts SESSION_DAYS after its last use.
 */
export function sessionUser(db: Db, token: string): { user: UserRow; sessionHash: string } | null {
  const hash = tokenHash(token);
  const row = db.get<UserRow & { last_used_at: string; expires_at: string }>(
    `SELECT u.*, s.last_used_at, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND u.state = 'active'`,
    hash,
  );
  if (!row || row.expires_at < now()) return null;
  if (Date.parse(row.last_used_at) < Date.now() - 3_600_000) {
    db.run(
      'UPDATE sessions SET last_used_at = ?, expires_at = ? WHERE token_hash = ?',
      now(),
      inDays(SESSION_DAYS),
      hash,
    );
  }
  return { user: row, sessionHash: hash };
}

/** Whether a session is still valid, for connections that outlive the request that opened them. */
export function sessionActive(db: Db, sessionHash: string): boolean {
  const row = db.get<{ expires_at: string }>(
    `SELECT s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND u.state = 'active'`,
    sessionHash,
  );
  return row !== undefined && row.expires_at >= now();
}

/** A new session for a user: its token, which exists only in this answer and as a hash. */
export function createSession(db: Db, userId: number, deviceName: string): string {
  const token = randomToken();
  db.run('DELETE FROM sessions WHERE expires_at < ?', now());
  db.run(
    'INSERT INTO sessions (token_hash, user_id, device_name, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    tokenHash(token),
    userId,
    deviceName,
    now(),
    now(),
    inDays(SESSION_DAYS),
  );
  return token;
}
