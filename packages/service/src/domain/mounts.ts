import {
  isMarkdown,
  normalizeRelPath,
  type ShareMode,
  type TreeFile,
  toMountPath,
  topLevelFolder,
  toRepoPath,
} from '@vault-colab/shared';
import type { Db } from '../db.ts';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../errors.ts';
import type { BareRepo, TreeChange } from '../git/repo.ts';
import type { RepoManager } from '../repos.ts';
import { mountWithUser, rootMountOf, shareMountNames } from '../store/mounts.ts';
import { isRepoOwner } from '../store/owners.ts';
import type { MountRow, RepoRow, ShareRow } from '../store/rows.ts';
import { setShareHealth, shareById, sharesOfRepo } from '../store/shares.ts';

// Mounts under the access rules (design doc: Access rules and security). This
// code finds the part of a repo to which a user has access through a mount. It
// also finds the contents of the mount at the current head of the repo. All the
// routes that read or write notes use this code before they use a clone.

/** A mount for one user: the repo, the part of the repo in the mount, and the type of access. */
export interface ResolvedMount {
  repo: RepoRow;
  /** The repo path of the shared folder, with the slash at its end. '' for a root mount. */
  prefix: string;
  mode: ShareMode;
  /** Root mounts: top-level folders that belong to share mounts, lower case. */
  excluded: Set<string>;
  /** Share mounts: the share. Its folder must exist. */
  share: ShareRow | null;
}

/** The maximum number of subtrees in the cache. This is more than the vaults and shared folders of one household. */
const MAX_SUBTREES = 50;

const SHARE_PAUSED = "the shared folder is not in the owner's repo. The share is paused";

/**
 * The folder name of a share mount: one segment that does not start with a dot.
 * If a mount has the name `.obsidian`, the shared notes go into the config
 * folder, and the root mount no longer syncs that folder. Names like `.trash`
 * cause similar problems.
 */
export function mountName(raw: string): string {
  const name = normalizeRelPath(raw.trim());
  if (name.includes('/')) throw badRequest('a mount name must be the name of one folder');
  if (name.startsWith('.')) throw badRequest('a mount name must not start with "."');
  return name;
}

/** Live co-editing is only for Markdown notes. */

export class Mounts {
  private readonly db: Db;
  private readonly repos: RepoManager;
  /**
   * The blob shas in the subtree of a mount at its current head, for the blob
   * check (Access rules, step 5). A tree read fills this cache. Thus the blob
   * reads of a sync cost one ls-tree for each head, and not one for each file.
   *
   * The cache keeps only the last head of each subtree, because each change
   * makes a new head and no device asks for an old one. One head uses
   * approximately 150 bytes for each file. The cache first removes the subtrees
   * that were not used for the longest time.
   */
  private readonly subtrees = new Map<string, { head: string; shas: Set<string> }>();

  constructor(db: Db, repos: RepoManager) {
    this.db = db;
    this.repos = repos;
  }

  // --- the mounts of a vault and their names ------------------------------------

  /** A mount of one of the user's vaults, or 404. Thus a user cannot find the mounts of other users. */
  own(mountId: number, userId: number): MountRow & { user_id: number } {
    const m = mountWithUser(this.db, mountId);
    if (!m || m.user_id !== userId) throw notFound();
    return m;
  }

  share(shareId: number): ShareRow | undefined {
    return shareById(this.db, shareId);
  }

  /** The top-level folders of the vault that are mounts: shares, and shares from peers. */
  shareMountNames(vaultId: number): string[] {
    return shareMountNames(this.db, vaultId);
  }

  rootRepoOf(vaultId: number): RepoRow | undefined {
    const m = rootMountOf(this.db, vaultId);
    return m?.repo_id ? this.repos.row(m.repo_id) : undefined;
  }

  /** The top-level folders of a repo at its head, in lower case. */
  async topLevelFolders(row: RepoRow): Promise<Set<string>> {
    const { repo, head } = await this.repos.fresh(row);
    if (!head) return new Set();
    const names = new Set<string>();
    for (const e of await repo.listTree(head)) {
      const top = topLevelFolder(e.path);
      if (top) names.add(top.toLowerCase());
    }
    return names;
  }

  /**
   * The folder name of a share mount must not be in use. It must not be the
   * name of a different mount, or of a top-level folder in the repo of the
   * vault. Letter case has no effect. `current` is the current name of a mount
   * during a rename. The mount can keep this name.
   */
  async checkName(vaultId: number, name: string, current: string | null = null): Promise<void> {
    const lower = name.toLowerCase();
    const taken = this.shareMountNames(vaultId).filter((n) => n !== current);
    if (taken.some((n) => n.toLowerCase() === lower)) throw conflict('name_clash');
    const root = this.rootRepoOf(vaultId);
    if (root && (await this.topLevelFolders(root)).has(lower)) {
      throw conflict('name_clash', `the vault already has the top-level folder ${name}`);
    }
  }

  /**
   * Makes a repo the root mount of a vault. The service rejects this while a
   * share mount of the vault has the same name as a top-level folder of the
   * repo. If it did not, the files of that folder go into the folder of the
   * share.
   */
  async checkRoot(vaultId: number, repo: RepoRow): Promise<void> {
    const folders = await this.topLevelFolders(repo);
    const clash = this.shareMountNames(vaultId).find((n) => folders.has(n.toLowerCase()));
    if (clash) throw conflict('name_clash', `the repo has a top-level folder with the same name as the mount ${clash}`);
  }

  // --- the access rules ----------------------------------------------------------

  /**
   * Access rules, steps 1 to 3. The mount must be in one of the user's vaults.
   * For a root mount, the user must be an owner of its repo. For a share mount,
   * the user must have an active (or broken) share. A share from a peer is on
   * the peer, and this service gives no data from it.
   */
  resolve(mountId: number, userId: number): ResolvedMount {
    const m = this.own(mountId, userId);
    if (m.kind === 'remote') throw notFound();
    if (m.kind === 'root') {
      const repo = this.repos.row(m.repo_id!);
      if (!repo || !isRepoOwner(this.db, repo.id, userId)) throw notFound();
      const excluded = new Set(this.shareMountNames(m.vault_id).map((n) => n.toLowerCase()));
      return { repo, prefix: '', mode: 'rw', excluded, share: null };
    }
    const share = this.share(m.share_id!)!;
    // A broken share is still valid here. tree() finds if the folder is there again.
    if (share.recipient_id !== userId || (share.state !== 'active' && share.state !== 'broken')) {
      throw new HttpError(410, 'mount_gone', `the state of the share is ${share.state}`);
    }
    return { repo: this.repos.row(share.repo_id)!, prefix: share.path, mode: share.mode, excluded: new Set(), share };
  }

  /** Access rules, step 3: a write is possible only with a read-write mount. */
  requireWritable(r: ResolvedMount): void {
    if (r.mode !== 'rw') throw forbidden('the share is read-only');
  }

  /** A share without its folder is paused. Through it, a user cannot save, revert or edit live. */
  requireActiveShare(r: ResolvedMount): void {
    if (r.share && r.share.state !== 'active') throw conflict('share_broken', SHARE_PAUSED);
  }

  /**
   * True for a mount path in a top-level folder that is a share mount of the
   * vault. This path is not in the root mount.
   */
  isExcluded(r: ResolvedMount, mountPath: string): boolean {
    const top = topLevelFolder(mountPath);
    return top !== null && r.excluded.has(top.toLowerCase());
  }

  /** Selects the repo paths in a mount. If `paths` (mount paths) is given, selects only those. */
  inMount(r: ResolvedMount, paths?: readonly string[]): (repoPath: string) => boolean {
    const wanted = paths ? new Set(paths) : null;
    return (path) => {
      const p = toMountPath(r.prefix, path);
      return p !== null && !this.isExcluded(r, p) && (wanted === null || wanted.has(p));
    };
  }

  /** Changes a mount path to its repo path. In a root mount, rejects a path in the folder of a share mount. */
  toRepo(r: ResolvedMount, mountPath: string): string {
    const p = normalizeRelPath(mountPath);
    if (this.isExcluded(r, p)) throw badRequest(`${p} is in a share mount`);
    return toRepoPath(r.prefix, p);
  }

  /** The repo path for a mount path, if the mount has access to it as a live note. If not, null. */
  livePath(r: ResolvedMount, mountPath: string): string | null {
    if (r.share && r.share.state !== 'active') return null;
    if (!isMarkdown(mountPath) || this.isExcluded(r, mountPath)) return null;
    return toRepoPath(r.prefix, mountPath);
  }

  // --- the contents of a mount ------------------------------------------------------

  /**
   * The files of the mount at the head of the working copy, as mount paths, and
   * its unsaved paths. If the folder of a share is missing, the result is never
   * an empty tree. The sync of the recipient reads an empty tree as a deletion
   * of all the files.
   */
  async tree(r: ResolvedMount): Promise<{ repo: BareRepo; head: string | null; files: TreeFile[]; unsaved: string[] }> {
    const { repo, head, unsaved: changed } = await this.repos.fresh(r.repo);
    const unsaved = changed
      .map((ch) => toMountPath(r.prefix, ch.path))
      .filter((p): p is string => p !== null && !this.isExcluded(r, p));
    const files = head
      ? (await repo.listTree(head, r.prefix))
          .map((e) => ({ path: toMountPath(r.prefix, e.path)!, sha: e.sha, size: e.size }))
          .filter((f) => !this.isExcluded(r, f.path))
      : [];
    if (r.share) {
      this.setShareHealth(r.share, files.length > 0);
      if (files.length === 0) throw conflict('share_broken', SHARE_PAUSED);
    }
    if (head) {
      const key = this.subtreeKey(r);
      this.subtrees.delete(key);
      this.subtrees.set(key, { head, shas: new Set(files.map((f) => f.sha)) });
      if (this.subtrees.size > MAX_SUBTREES) this.subtrees.delete(this.subtrees.keys().next().value!);
    }
    return { repo, head, files, unsaved };
  }

  /** The blob shas that the mount can read at its current head. They come from the cache if they are there. */
  async shas(r: ResolvedMount): Promise<{ repo: BareRepo; shas: Set<string> }> {
    const { repo, head } = await this.repos.fresh(r.repo);
    const key = this.subtreeKey(r);
    const cached = this.subtrees.get(key);
    if (cached && cached.head === head) {
      this.subtrees.delete(key);
      this.subtrees.set(key, cached);
      return { repo, shas: cached.shas };
    }
    const tree = await this.tree(r);
    return { repo: tree.repo, shas: new Set(tree.files.map((f) => f.sha)) };
  }

  /** The unsaved changes of the working copy in the mount, with repo paths. */
  async unsaved(r: ResolvedMount): Promise<TreeChange[]> {
    const { unsaved } = await this.repos.fresh(r.repo);
    const keep = this.inMount(r);
    return unsaved.filter((ch) => keep(ch.path));
  }

  /**
   * Unsaved renames with the two paths in the mount, as a map from the new
   * mount path to the old one. Git finds them by content.
   */
  async renames(r: ResolvedMount): Promise<Map<string, string>> {
    const { repo, head } = await this.repos.fresh(r.repo);
    if (!head) return new Map();
    const pairs = new Map<string, string>();
    const keep = this.inMount(r);
    for (const [to, from] of await repo.renames(await repo.parentOf(head), head)) {
      if (keep(to) && keep(from)) pairs.set(toMountPath(r.prefix, to)!, toMountPath(r.prefix, from)!);
    }
    return pairs;
  }

  /**
   * The mount paths together with the second path of each rename. A save or a
   * revert always includes the two paths of a rename.
   */
  async withRenames(r: ResolvedMount, paths: readonly string[]): Promise<string[]> {
    const all = new Set(paths);
    for (const [to, from] of await this.renames(r)) {
      if (all.has(to) || all.has(from)) {
        all.add(to);
        all.add(from);
      }
    }
    return [...all];
  }

  // --- the condition of shares --------------------------------------------------------

  /** Examines all the accepted shares of a repo after its head changed. */
  async refreshShares(row: RepoRow): Promise<void> {
    const shares = sharesOfRepo(this.db, row.id, ['active', 'broken']);
    if (shares.length === 0) return;
    const { repo, head } = await this.repos.fresh(row);
    for (const s of shares) this.setShareHealth(s, head !== null && (await repo.listTree(head, s.path)).length > 0);
  }

  /**
   * Design doc: "Owner renames or moves a shared folder". If the folder of a
   * share is missing at the head, the share is broken. It is active again when
   * the folder is back. The commits of a recipient never remove the folder
   * (would_empty_share). Thus an empty prefix always means that the owner moved
   * or deleted it.
   */
  private setShareHealth(share: ShareRow, present: boolean): void {
    if (!present && share.state === 'active') setShareHealth(this.db, share.id, 'broken');
    if (present && share.state === 'broken') setShareHealth(this.db, share.id, 'active');
  }

  private subtreeKey(r: ResolvedMount): string {
    return `${r.repo.id}:${r.prefix}:${[...r.excluded].sort().join('/')}`;
  }
}
