import { type Db, now } from '../db.ts';
import type { PeerRow } from './rows.ts';

// The peers that must still end the sessions of a user (docs/design/federation.md).

export type SessionEnd = Pick<PeerRow, 'name' | 'url'> & { id: number; username: string };

/** For all the active peers. An entry that is there already gets a new id. */
export const insertSessionEnds = (db: Db, username: string): void =>
  void db.run(
    `INSERT OR REPLACE INTO session_ends (peer_id, username, created_at)
     SELECT id, ?, ? FROM peers WHERE state = 'active'`,
    username,
    now(),
  );

/** Of one user, or of all the users for null. The oldest is first. */
export const sessionEnds = (db: Db, username: string | null): SessionEnd[] =>
  db.all<SessionEnd>(
    `SELECT e.id, e.username, p.name, p.url FROM session_ends e JOIN peers p ON p.id = e.peer_id
     WHERE ? IS NULL OR e.username = ? ORDER BY e.id`,
    username,
    username,
  );

export const deleteSessionEnd = (db: Db, id: number): void => void db.run('DELETE FROM session_ends WHERE id = ?', id);

export const deleteSessionEndsOfPeer = (db: Db, peerId: number): void =>
  void db.run('DELETE FROM session_ends WHERE peer_id = ?', peerId);
