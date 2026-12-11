import type { AdminShareInfo, ShareMode, ShareState } from '@vault-colab/shared';
import { type Db, now } from '../db.ts';
import type { ShareRow } from './rows.ts';

// The shares table: a folder of a repo, offered by one of its owners to
// another user, here or a peer's.

export const shareById = (db: Db, id: number): ShareRow | undefined =>
  db.get<ShareRow>('SELECT * FROM shares WHERE id = ?', id);

/** A share, with the name of who offered it. */
export const shareWithSharer = (db: Db, id: number) =>
  db.get<ShareRow & { shared_by: string }>(
    'SELECT s.*, u.username AS shared_by FROM shares s JOIN users u ON u.id = s.created_by WHERE s.id = ?',
    id,
  );

/** A repo's shares in any of these states. */
export const sharesOfRepo = (db: Db, repoId: number, states: readonly ShareState[]): ShareRow[] =>
  db.all<ShareRow>(
    `SELECT * FROM shares WHERE repo_id = ? AND state IN (${states.map(() => '?').join(', ')})`,
    repoId,
    ...states,
  );

/** How many shares a user offered that are still open: offered, active or broken. */
export const openSharesBy = (db: Db, userId: number): number =>
  db.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM shares WHERE created_by = ? AND state IN ('offered', 'active', 'broken')",
    userId,
  )!.n;

/** How many shares to a user have not ended. */
export const sharesTo = (db: Db, userId: number): number =>
  db.get<{ n: number }>("SELECT COUNT(*) AS n FROM shares WHERE recipient_id = ? AND state != 'revoked'", userId)!.n;

export const insertShare = (
  db: Db,
  s: { repoId: number; path: string; createdBy: number; recipientId: number; mode: ShareMode },
): number =>
  db.run(
    "INSERT INTO shares (repo_id, path, created_by, recipient_id, mode, state, created_at) VALUES (?, ?, ?, ?, ?, 'offered', ?)",
    s.repoId,
    s.path,
    s.createdBy,
    s.recipientId,
    s.mode,
    now(),
  ).id;

export const deleteShare = (db: Db, id: number): void => void db.run('DELETE FROM shares WHERE id = ?', id);

export const setShareMode = (db: Db, id: number, mode: ShareMode): void =>
  void db.run('UPDATE shares SET mode = ? WHERE id = ?', mode, id);

/** A share's health: broken while its folder is missing, active again once it is back. */
export const setShareHealth = (db: Db, id: number, state: 'active' | 'broken'): void =>
  void db.run('UPDATE shares SET state = ? WHERE id = ?', state, id);

/** The recipient added the share to a vault; when they first did is kept. */
export const acceptShare = (db: Db, id: number): void =>
  void db.run("UPDATE shares SET state = 'active', accepted_at = COALESCE(accepted_at, ?) WHERE id = ?", now(), id);

export const revokeShare = (db: Db, id: number): void =>
  void db.run("UPDATE shares SET state = 'revoked', revoked_at = ? WHERE id = ?", now(), id);

/** Every share to a peer's remote users ends. */
export const revokeSharesToPeer = (db: Db, peerId: number): void =>
  void db.run(
    `UPDATE shares SET state = 'revoked', revoked_at = ?
     WHERE state != 'revoked' AND recipient_id IN (SELECT id FROM users WHERE peer_id = ?)`,
    now(),
    peerId,
  );

/** The shares of the repos a user owns that have not ended, with their recipient's name. */
export const sharesOwnedBy = (db: Db, userId: number) =>
  db.all<ShareRow & { recipient: string }>(
    `SELECT s.*, u.username AS recipient FROM shares s
     JOIN repo_owners o ON o.repo_id = s.repo_id AND o.user_id = ?
     JOIN users u ON u.id = s.recipient_id
     WHERE s.state != 'revoked' ORDER BY s.id`,
    userId,
  );

/** The shares offered to a user that are still open, with who offered them. */
export const sharesOfferedTo = (db: Db, userId: number) =>
  db.all<ShareRow & { shared_by: string }>(
    `SELECT s.*, u.username AS shared_by FROM shares s JOIN users u ON u.id = s.created_by
     WHERE s.recipient_id = ? AND s.state IN ('offered', 'active', 'broken') ORDER BY s.id`,
    userId,
  );

/** Every share with its repo and both people, newest first, for the admin page. */
export const shareList = (db: Db): AdminShareInfo[] =>
  db.all<AdminShareInfo>(
    `SELECT s.id, r.url AS repo, s.path, o.username AS shared_by, u.username AS recipient, s.mode, s.state,
       s.created_at, s.accepted_at, s.revoked_at
     FROM shares s JOIN repos r ON r.id = s.repo_id JOIN users o ON o.id = s.created_by
     JOIN users u ON u.id = s.recipient_id ORDER BY s.id DESC`,
  );
