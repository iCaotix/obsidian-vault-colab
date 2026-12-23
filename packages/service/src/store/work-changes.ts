import type { UnsavedChanger } from '@vault-collab/shared';
import type { Db } from '../db.ts';

// The users who changed each unsaved path of a repo, and the number of bytes,
// for the author and the co-authors of a save (docs/design/working-copy.md).

/** For more than one change, use the transaction of the caller. */
export const recordChange = (db: Db, repoId: number, path: string, userId: number, bytes: number, at: string): void =>
  void db.run(
    `INSERT INTO work_changes (repo_id, path, user_id, bytes, changed_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (repo_id, path, user_id) DO UPDATE SET bytes = bytes + excluded.bytes, changed_at = excluded.changed_at`,
    repoId,
    path,
    userId,
    bytes,
    at,
  );

/** For paths that were saved or reverted. */
export function forgetChanges(db: Db, repoId: number, paths: Iterable<string>): void {
  db.tx(() => {
    for (const path of paths) db.run('DELETE FROM work_changes WHERE repo_id = ? AND path = ?', repoId, path);
  });
}

export const changedMost = (db: Db, repoId: number, path: string): string | undefined =>
  db.get<{ username: string }>(
    `SELECT u.username FROM work_changes w JOIN users u ON u.id = w.user_id
     WHERE w.repo_id = ? AND w.path = ? ORDER BY w.bytes DESC, u.id LIMIT 1`,
    repoId,
    path,
  )?.username;

/** With the most bytes first. */
export const changersOf = (db: Db, repoId: number) =>
  db.all<UnsavedChanger & { path: string }>(
    `SELECT w.path, u.username, u.author_name, w.bytes, w.changed_at FROM work_changes w
     JOIN users u ON u.id = w.user_id WHERE w.repo_id = ? ORDER BY w.bytes DESC, u.username`,
    repoId,
  );

/** The time of the last change of each unsaved path, in milliseconds. */
export const changeTimes = (db: Db, repoId: number): Map<string, number> =>
  new Map(
    db
      .all<{ path: string; at: string }>(
        'SELECT path, max(changed_at) AS at FROM work_changes WHERE repo_id = ? GROUP BY path',
        repoId,
      )
      .map((row): [string, number] => [row.path, Date.parse(row.at)]),
  );

export const changeBytes = (db: Db, repoId: number) =>
  db.all<{ path: string; user_id: number; bytes: number }>(
    'SELECT path, user_id, bytes FROM work_changes WHERE repo_id = ?',
    repoId,
  );
