import type { AdminShareInfo, ShareMode, ShareState } from '@vault-colab/shared';
import { type Db, now } from '../db.ts';
import type { ShareRow } from './rows.ts';

// The shares table: a folder of a repo that one of its owners offers to a
// different user, here or at a peer.

export const shareById = (db: Db, id: number): ShareRow | undefined =>
  db.get<ShareRow>('SELECT * FROM shares WHERE id = ?', id);

/** A share, with the name of the user who offered it. */
export const shareWithSharer = (db: Db, id: number) =>
  db.get<ShareRow & { shared_by: string }>(
    'SELECT s.*, u.username AS shared_by FROM shares s JOIN users u ON u.id = s.created_by WHERE s.id = ?',
    id,
  );

/** The shares of a repo that have one of these states. */
export const sharesOfRepo = (db: Db, repoId: number, states: readonly ShareState[]): ShareRow[] =>
  db.all<ShareRow>(
    `SELECT * FROM shares WHERE repo_id = ? AND state IN (${states.map(() => '?').join(', ')})`,
    repoId,
    ...states,
  );

/** The number of open shares that a user offered: offered, active or broken. */
export const openSharesBy = (db: Db, userId: number): number =>
  db.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM shares WHERE created_by = ? AND state IN ('offered', 'active', 'broken')",
    userId,
  )!.n;

/** The number of shares to a user that are not ended. */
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

/** The condition of a share: broken while its folder is missing, and active when the folder is there again. */
export const setShareHealth = (db: Db, id: number, state: 'active' | 'broken'): void =>
  void db.run('UPDATE shares SET state = ? WHERE id = ?', state, id);

/** The recipient added the share to a vault. The time of the first addition does not change. */
export const acceptShare = (db: Db, id: number): void =>
  void db.run("UPDATE shares SET state = 'active', accepted_at = COALESCE(accepted_at, ?) WHERE id = ?", now(), id);

export const revokeShare = (db: Db, id: number): void =>
  void db.run("UPDATE shares SET state = 'revoked', revoked_at = ? WHERE id = ?", now(), id);

/** Ends all the shares to the remote users of a peer. */
export const revokeSharesToPeer = (db: Db, peerId: number): void =>
  void db.run(
    `UPDATE shares SET state = 'revoked', revoked_at = ?
     WHERE state != 'revoked' AND recipient_id IN (SELECT id FROM users WHERE peer_id = ?)`,
    now(),
    peerId,
  );

/** The shares that are not ended in the repos of a user, with the name of their recipient. */
export const sharesOwnedBy = (db: Db, userId: number) =>
  db.all<ShareRow & { recipient: string }>(
    `SELECT s.*, u.username AS recipient FROM shares s
     JOIN repo_owners o ON o.repo_id = s.repo_id AND o.user_id = ?
     JOIN users u ON u.id = s.recipient_id
     WHERE s.state != 'revoked' ORDER BY s.id`,
    userId,
  );

/** The open shares that are offered to a user, with the users who offered them. */
export const sharesOfferedTo = (db: Db, userId: number) =>
  db.all<ShareRow & { shared_by: string }>(
    `SELECT s.*, u.username AS shared_by FROM shares s JOIN users u ON u.id = s.created_by
     WHERE s.recipient_id = ? AND s.state IN ('offered', 'active', 'broken') ORDER BY s.id`,
    userId,
  );

/** All the shares with their repo and the two persons, for the admin page. The newest share is first. */
export const shareList = (db: Db): AdminShareInfo[] =>
  db.all<AdminShareInfo>(
    `SELECT s.id, r.url AS repo, s.path, o.username AS shared_by, u.username AS recipient, s.mode, s.state,
       s.created_at, s.accepted_at, s.revoked_at
     FROM shares s JOIN repos r ON r.id = s.repo_id JOIN users o ON o.id = s.created_by
     JOIN users u ON u.id = s.recipient_id ORDER BY s.id DESC`,
  );
