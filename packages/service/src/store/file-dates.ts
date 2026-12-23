import type { Db } from '../db.ts';

// The time of the last change of each file (docs/design/working-copy.md, Dates of
// the files). A row applies only while the file has the blob `sha`.

export interface FileDate {
  path: string;
  sha: string;
  /** In milliseconds. */
  mtime: number;
}

export const fileDates = (db: Db, repoId: number): Map<string, FileDate> =>
  new Map(
    db
      .all<FileDate>('SELECT path, sha, mtime FROM file_dates WHERE repo_id = ?', repoId)
      .map((row): [string, FileDate] => [row.path, row]),
  );

export const fileDate = (db: Db, repoId: number, path: string): FileDate | undefined =>
  db.get<FileDate>('SELECT path, sha, mtime FROM file_dates WHERE repo_id = ? AND path = ?', repoId, path);

/** For more than one file, use the transaction of the caller. */
export const setFileDate = (db: Db, repoId: number, { path, sha, mtime }: FileDate): void =>
  void db.run(
    `INSERT INTO file_dates (repo_id, path, sha, mtime) VALUES (?, ?, ?, ?)
     ON CONFLICT (repo_id, path) DO UPDATE SET sha = excluded.sha, mtime = excluded.mtime`,
    repoId,
    path,
    sha,
    mtime,
  );

export const forgetFileDate = (db: Db, repoId: number, path: string): void =>
  void db.run('DELETE FROM file_dates WHERE repo_id = ? AND path = ?', repoId, path);
