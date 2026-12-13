import type { UnsavedChanger } from '@vault-colab/shared';
import type { Db } from '../db.ts';

// The work_changes table (design doc: Working copy and Save): the users who
// changed each unsaved path of a repo, and the number of bytes. The save of a
// path uses this for its author and its co-authors.

/**
 * Adds the number of bytes that a user changed in a path. For more than one
 * change, use the transaction of the caller.
 */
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

/** The paths were saved or reverted. Deletes the record of who changed them. */
export function forgetChanges(db: Db, repoId: number, paths: Iterable<string>): void {
  db.tx(() => {
    for (const path of paths) db.run('DELETE FROM work_changes WHERE repo_id = ? AND path = ?', repoId, path);
  });
}

/** The user who changed an unsaved path the most. */
export const changedMost = (db: Db, repoId: number, path: string): string | undefined =>
  db.get<{ username: string }>(
    `SELECT u.username FROM work_changes w JOIN users u ON u.id = w.user_id
     WHERE w.repo_id = ? AND w.path = ? ORDER BY w.bytes DESC, u.id LIMIT 1`,
    repoId,
    path,
  )?.username;

/** All the unsaved paths of a repo with the users who changed them, with the most bytes first. */
export const changersOf = (db: Db, repoId: number) =>
  db.all<UnsavedChanger & { path: string }>(
    `SELECT w.path, u.username, u.author_name, w.bytes, w.changed_at FROM work_changes w
     JOIN users u ON u.id = w.user_id WHERE w.repo_id = ? ORDER BY w.bytes DESC, u.username`,
    repoId,
  );

/** The number of changed bytes for each path and user, to select the authors of a save. */
export const changeBytes = (db: Db, repoId: number) =>
  db.all<{ path: string; user_id: number; bytes: number }>(
    'SELECT path, user_id, bytes FROM work_changes WHERE repo_id = ?',
    repoId,
  );
