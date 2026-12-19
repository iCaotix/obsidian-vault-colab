import type { Db } from '../db.ts';

// Git LFS (docs/design/git-lfs.md): the pointer blobs and the content of their objects.

export interface LfsBlobRow {
  pointer_sha: string;
  content_sha: string;
  oid: string;
  size: number;
  uploaded: number;
}

export const lfsBlobs = (db: Db, repoId: number): LfsBlobRow[] =>
  db.all<LfsBlobRow>('SELECT pointer_sha, content_sha, oid, size, uploaded FROM lfs_blobs WHERE repo_id = ?', repoId);

export const addLfsBlob = (db: Db, repoId: number, b: Omit<LfsBlobRow, 'uploaded'>, uploaded: boolean): void =>
  void db.run(
    `INSERT INTO lfs_blobs (repo_id, pointer_sha, content_sha, oid, size, uploaded) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (repo_id, pointer_sha) DO UPDATE SET uploaded = max(uploaded, excluded.uploaded)`,
    repoId,
    b.pointer_sha,
    b.content_sha,
    b.oid,
    b.size,
    uploaded ? 1 : 0,
  );

export const markLfsUploaded = (db: Db, repoId: number, pointerSha: string): void =>
  void db.run('UPDATE lfs_blobs SET uploaded = 1 WHERE repo_id = ? AND pointer_sha = ?', repoId, pointerSha);

export const resetLfsUploads = (db: Db, repoId: number): void =>
  void db.run('UPDATE lfs_blobs SET uploaded = 0 WHERE repo_id = ?', repoId);
