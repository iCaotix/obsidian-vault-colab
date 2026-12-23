import { gitBlobSha, type ShareMode, toMountPath } from '@vault-collab/shared';
import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import { HttpError, notFound } from '../errors.ts';
import { mib } from '../http/context.ts';
import type { LiveBackend, LiveGrant } from '../live.ts';
import type { RepoManager } from '../repos.ts';
import { liveDocument, liveGrantMounts } from '../store/live.ts';
import { userById } from '../store/users.ts';
import type { Mounts, ResolvedMount } from './mounts.ts';

// Live documents and Git (docs/design/live-editing.md).

/**
 * The id of the document must be one that this user received through a mount, and
 * that mount must still have access to the file. If more than one mount has
 * access, read-write has priority.
 */
function liveAccess(db: Db, mounts: Mounts, userId: number, documentId: string): LiveGrant | null {
  const doc = liveDocument(db, documentId);
  if (!doc) return null;
  let mode: ShareMode | null = null;
  for (const mount_id of liveGrantMounts(db, userId, documentId)) {
    let r: ResolvedMount;
    try {
      r = mounts.resolve(mount_id, userId);
    } catch {
      continue;
    }
    if (r.repo.id !== doc.repo_id) continue;
    const mountPath = toMountPath(r.prefix, doc.path);
    if (mountPath === null || mounts.livePath(r, mountPath) !== doc.path) continue;
    if (r.mode === 'rw') return { repoId: doc.repo_id, path: doc.path, mode: 'rw' };
    mode = r.mode;
  }
  return mode ? { repoId: doc.repo_id, path: doc.path, mode } : null;
}

/** The functions in `accessListeners` run after a request that can remove access (app.ts). */
export function liveBackend(
  { db, repos, mounts, config }: { db: Db; repos: RepoManager; mounts: Mounts; config: Config },
  accessListeners: Set<() => void>,
): LiveBackend {
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  return {
    access: (userId, documentId) => liveAccess(db, mounts, userId, documentId),

    onHeadChange: (listener) => repos.onHeadChange(listener),

    onAccessChange: (listener) => void accessListeners.add(listener),

    locate(documentId) {
      const doc = liveDocument(db, documentId);
      return doc ? { repoId: doc.repo_id, path: doc.path } : null;
    },

    username: (userId) => userById(db, userId)?.username ?? null,

    async refresh(repoId) {
      const row = repos.row(repoId);
      if (row) await repos.fresh(row);
    },

    async load(repoId, path) {
      const row = repos.row(repoId);
      if (!row) throw notFound();
      const { repo, head } = await repos.fresh(row);
      const entry = head ? (await repo.entriesAt(head, [path])).get(path) : undefined;
      if (!entry) return { text: '', sha: null };
      // A note that is not UTF-8 cannot be live. Its connection gets an error when it loads.
      return { text: utf8.decode(await repo.readBlob(entry.sha)), sha: entry.sha };
    },

    async commit(repoId, path, base, text, typed) {
      const row = repos.row(repoId);
      if (!row) throw notFound();
      const content = new TextEncoder().encode(text);
      if (content.byteLength > config.maxFileBytes) {
        throw new HttpError(413, 'file_too_large', `${path} is larger than ${mib(config.maxFileBytes)}`);
      }
      // The user who typed the most is the author of the save.
      await repos.stage(
        row,
        [base ? { op: 'update', path, sha: base, content } : { op: 'create', path, content }],
        typed,
        // A note that is new in the repo goes out immediately, because the other devices do not have the file.
        { live: base !== null },
      );
      await mounts.refreshShares(row);
      return gitBlobSha(content);
    },
  };
}
