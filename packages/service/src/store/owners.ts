import type { Db } from '../db.ts';

// The repo_owners table: the owners of a repo (design doc: Co-owners), and who
// made them an owner.

/** True if a user owns a repo. */
export const isRepoOwner = (db: Db, repoId: number, userId: number): boolean =>
  db.get('SELECT 1 AS x FROM repo_owners WHERE repo_id = ? AND user_id = ?', repoId, userId) !== undefined;

/** Makes a user an owner of a repo. If they are already an owner, there is no change. */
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

/** The names of the owners of a repo, sorted. */
export const ownerNames = (db: Db, repoId: number): string[] =>
  db
    .all<{ username: string }>(
      'SELECT u.username FROM repo_owners o JOIN users u ON u.id = o.user_id WHERE o.repo_id = ? ORDER BY u.username',
      repoId,
    )
    .map((o) => o.username);

/** The number of repos that have this user as their only owner. */
export const soleOwnedCount = (db: Db, userId: number): number =>
  db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM repo_owners o WHERE o.user_id = ?
     AND NOT EXISTS (SELECT 1 FROM repo_owners p WHERE p.repo_id = o.repo_id AND p.user_id != o.user_id)`,
    userId,
  )!.n;
