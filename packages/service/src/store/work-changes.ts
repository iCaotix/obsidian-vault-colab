import type { UnsavedChanger } from '@vault-colab/shared';
import type { Db } from '../db.ts';

// The work_changes table (design doc: Working copy and Save): who changed
// which unsaved path of a repo, and by how many bytes, for the author and
// co-authors of the save that takes it.

/** Count bytes a user changed of a path; inside the caller's transaction for several. */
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

/** The paths were saved or reverted: nobody changed them any more. */
export function forgetChanges(db: Db, repoId: number, paths: Iterable<string>): void {
  db.tx(() => {
    for (const path of paths) db.run('DELETE FROM work_changes WHERE repo_id = ? AND path = ?', repoId, path);
  });
}

/** Who changed an unsaved path most. */
export const changedMost = (db: Db, repoId: number, path: string): string | undefined =>
  db.get<{ username: string }>(
    `SELECT u.username FROM work_changes w JOIN users u ON u.id = w.user_id
     WHERE w.repo_id = ? AND w.path = ? ORDER BY w.bytes DESC, u.id LIMIT 1`,
    repoId,
    path,
  )?.username;

/** Every unsaved path of a repo with who changed it, most bytes first. */
export const changersOf = (db: Db, repoId: number) =>
  db.all<UnsavedChanger & { path: string }>(
    `SELECT w.path, u.username, u.author_name, w.bytes, w.changed_at FROM work_changes w
     JOIN users u ON u.id = w.user_id WHERE w.repo_id = ? ORDER BY w.bytes DESC, u.username`,
    repoId,
  );

/** Bytes changed per path and user, for picking a save's authors. */
export const changeBytes = (db: Db, repoId: number) =>
  db.all<{ path: string; user_id: number; bytes: number }>(
    'SELECT path, user_id, bytes FROM work_changes WHERE repo_id = ?',
    repoId,
  );
