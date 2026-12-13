import type { Db } from '../db.ts';

export const isRepoOwner = (db: Db, repoId: number, userId: number): boolean =>
  db.get('SELECT 1 AS x FROM repo_owners WHERE repo_id = ? AND user_id = ?', repoId, userId) !== undefined;

/** If the user is already an owner, there is no change. */
export const addOwner = (db: Db, repoId: number, userId: number, addedBy: number): void =>
  void db.run(
    'INSERT OR IGNORE INTO repo_owners (repo_id, user_id, added_by) VALUES (?, ?, ?)',
    repoId,
    userId,
    addedBy,
  );

export const removeOwner = (db: Db, repoId: number, userId: number): void =>
  void db.run('DELETE FROM repo_owners WHERE repo_id = ? AND user_id = ?', repoId, userId);

export const ownerCount = (db: Db, repoId: number): number =>
  db.get<{ n: number }>('SELECT COUNT(*) AS n FROM repo_owners WHERE repo_id = ?', repoId)!.n;

export const ownerNames = (db: Db, repoId: number): string[] =>
  db
    .all<{ username: string }>(
      'SELECT u.username FROM repo_owners o JOIN users u ON u.id = o.user_id WHERE o.repo_id = ? ORDER BY u.username',
      repoId,
    )
    .map((o) => o.username);

export const soleOwnedCount = (db: Db, userId: number): number =>
  db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM repo_owners o WHERE o.user_id = ?
     AND NOT EXISTS (SELECT 1 FROM repo_owners p WHERE p.repo_id = o.repo_id AND p.user_id != o.user_id)`,
    userId,
  )!.n;
