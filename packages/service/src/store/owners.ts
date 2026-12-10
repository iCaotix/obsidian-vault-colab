import type { Db } from '../db.ts';

/** Whether a user owns a repo (design doc: Co-owners). */
export const isRepoOwner = (db: Db, repoId: number, userId: number): boolean =>
  db.get('SELECT 1 AS x FROM repo_owners WHERE repo_id = ? AND user_id = ?', repoId, userId) !== undefined;
