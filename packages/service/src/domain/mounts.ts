import {
  isMarkdown,
  normalizeRelPath,
  type ShareMode,
  type TreeFile,
  toMountPath,
  topLevelFolder,
  toRepoPath,
} from '@vault-collab/shared';
import type { Db } from '../db.ts';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../errors.ts';
import type { BareRepo, TreeChange } from '../git/repo.ts';
import type { RepoManager } from '../repos.ts';
import { mountWithUser, rootMountOf, shareMountNames } from '../store/mounts.ts';
import { isRepoOwner } from '../store/owners.ts';
import type { MountRow, RepoRow, ShareRow } from '../store/rows.ts';
import { setShareHealth, shareById, sharesOfRepo } from '../store/shares.ts';

// Mounts under the access rules (docs/design/security.md). All the routes that
// read or write notes use this code before they use a clone.

export interface ResolvedMount {
  repo: RepoRow;
  /** The repo path of the shared folder, with the slash at its end. '' for a root mount. */
  prefix: string;
  mode: ShareMode;
  /** Root mounts: top-level folders that belong to share mounts, lower case. */
  excluded: Set<string>;
  /** Share mounts only. */
  share: ShareRow | null;
}

/** This is more than the vaults and shared folders of one household. */
const MAX_SUBTREES = 50;

const SHARE_PAUSED = "the shared folder is not in the owner's repo. The share is paused";

/**
 * If a mount has the name `.obsidian`, the shared notes go into the config
 * folder, and the root mount does not sync that folder. Names like `.trash`
 * cause similar problems.
 */
export function mountName(raw: string): string {
  const name = normalizeRelPath(raw.trim());
  if (name.includes('/')) throw badRequest('a mount name must be the name of one folder');
  if (name.startsWith('.')) throw badRequest('a mount name must not start with "."');
  return name;
}

export class Mounts {
  private readonly db: Db;
  private readonly repos: RepoManager;
  /**
   * The blob shas of a mount at its current head, for the blob check (Access
   * rules, step 5). A tree read fills this cache. Thus the blob reads of a sync
   * cost one ls-tree for each head, and not one for each file.
   *
   * The cache keeps only the last head of each subtree, because each change makes
   * a new head and no device asks for an old one. It first removes the subtrees
   * that were not used for the longest time.
   */
  private readonly subtrees = new Map<string, { head: string; shas: Set<string> }>();

  constructor(db: Db, repos: RepoManager) {
    this.db = db;
    this.repos = repos;
  }

  // --- the mounts of a vault and their names ------------------------------------

  /** 404 for a mount of a different user. Thus a user cannot find the mounts of other users. */
  own(mountId: number, userId: number): MountRow & { user_id: number } {
    const m = mountWithUser(this.db, mountId);
    if (!m || m.user_id !== userId) throw notFound();
    return m;
  }

  share(shareId: number): ShareRow | undefined {
    return shareById(this.db, shareId);
  }

  /** Shares, and shares from peers. */
  shareMountNames(vaultId: number): string[] {
    return shareMountNames(this.db, vaultId);
  }

  rootRepoOf(vaultId: number): RepoRow | undefined {
    const m = rootMountOf(this.db, vaultId);
    return m?.repo_id ? this.repos.row(m.repo_id) : undefined;
  }

  /** In lower case. */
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
   * The name must not be that of a different mount, or of a top-level folder in
   * the repo of the vault. Letter case has no effect. During a rename, the mount
   * can keep its `current` name.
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
   * A share mount must not have the name of a top-level folder of the repo. If it
   * has, the files of that folder go into the folder of the share.
   */
  async checkRoot(vaultId: number, repo: RepoRow): Promise<void> {
    const folders = await this.topLevelFolders(repo);
    const clash = this.shareMountNames(vaultId).find((n) => folders.has(n.toLowerCase()));
    if (clash) throw conflict('name_clash', `the repo has a top-level folder with the same name as the mount ${clash}`);
  }

  // --- the access rules ----------------------------------------------------------

  /** Access rules, steps 1 to 3. A share from a peer is on the peer, and this service gives no data from it. */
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
    // tree() finds if the folder of a broken share is there again.
    if (share.recipient_id !== userId || (share.state !== 'active' && share.state !== 'broken')) {
      throw new HttpError(410, 'mount_gone', `the state of the share is ${share.state}`);
    }
    return { repo: this.repos.row(share.repo_id)!, prefix: share.path, mode: share.mode, excluded: new Set(), share };
  }

  requireWritable(r: ResolvedMount): void {
    if (r.mode !== 'rw') throw forbidden('the share is read-only');
  }

  /** A share without its folder is paused. Through it, a user cannot save, revert or edit live. */
  requireActiveShare(r: ResolvedMount): void {
    if (r.share && r.share.state !== 'active') throw conflict('share_broken', SHARE_PAUSED);
  }

  /** True for a path in the folder of a share mount. This path is not in the root mount. */
  isExcluded(r: ResolvedMount, mountPath: string): boolean {
    const top = topLevelFolder(mountPath);
    return top !== null && r.excluded.has(top.toLowerCase());
  }

  /** `paths` are mount paths. */
  inMount(r: ResolvedMount, paths?: readonly string[]): (repoPath: string) => boolean {
    const wanted = paths ? new Set(paths) : null;
    return (path) => {
      const p = toMountPath(r.prefix, path);
      return p !== null && !this.isExcluded(r, p) && (wanted === null || wanted.has(p));
    };
  }

  /** In a root mount, rejects a path in the folder of a share mount. */
  toRepo(r: ResolvedMount, mountPath: string): string {
    const p = normalizeRelPath(mountPath);
    if (this.isExcluded(r, p)) throw badRequest(`${p} is in a share mount`);
    return toRepoPath(r.prefix, p);
  }

  /** Null if the mount has no access to the path as a live note. */
  livePath(r: ResolvedMount, mountPath: string): string | null {
    if (r.share && r.share.state !== 'active') return null;
    if (!isMarkdown(mountPath) || this.isExcluded(r, mountPath)) return null;
    return toRepoPath(r.prefix, mountPath);
  }

  // --- the contents of a mount ------------------------------------------------------

  /**
   * The files and the unsaved paths, as mount paths. If the folder of a share is
   * missing, the result is never an empty tree. The sync of the recipient reads an
   * empty tree as a deletion of all the files.
   */
  async tree(
    r: ResolvedMount,
  ): Promise<{ repo: BareRepo; head: string | null; files: Omit<TreeFile, 'mtime'>[]; unsaved: string[] }> {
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

  /** The files of `tree`, each with the time of its last change. */
  async dated(r: ResolvedMount, tree: Awaited<ReturnType<Mounts['tree']>>): Promise<TreeFile[]> {
    if (!tree.head) return [];
    const files = tree.files.map((f) => ({ path: toRepoPath(r.prefix, f.path), sha: f.sha }));
    const unsaved = new Set(tree.unsaved.map((p) => toRepoPath(r.prefix, p)));
    const dates = await this.repos.dates(r.repo, tree.repo, tree.head, files, unsaved);
    return tree.files.map((f, i) => ({ ...f, mtime: dates.get(files[i]!.path)! }));
  }

  /**
   * For a read of blobs. While the cached tree of the mount is that of the last
   * known working copy, this uses no lock, no fetch and no Git. Thus a read does
   * not wait for the changes and the pushes of other devices. If a blob is not
   * in the cached tree, `shas` reads the working copy again.
   */
  async readable(r: ResolvedMount, wanted: readonly string[]): Promise<{ repo: BareRepo; shas: Set<string> }> {
    const head = this.repos.lastWorkOf(r.repo.id);
    const cached = head ? this.subtrees.get(this.subtreeKey(r)) : undefined;
    const repo = cached?.head === head ? this.repos.readOnly(r.repo) : null;
    if (repo && cached && wanted.every((sha) => cached.shas.has(sha))) return { repo, shas: cached.shas };
    return this.shas(r);
  }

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

  /** With repo paths. */
  async unsaved(r: ResolvedMount): Promise<TreeChange[]> {
    const { unsaved } = await this.repos.fresh(r.repo);
    const keep = this.inMount(r);
    return unsaved.filter((ch) => keep(ch.path));
  }

  /** From the new mount path to the old one, if the two paths are in the mount. */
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

  /** A save or a revert always includes the two paths of a rename. */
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

  async refreshShares(row: RepoRow): Promise<void> {
    const shares = sharesOfRepo(this.db, row.id, ['active', 'broken']);
    if (shares.length === 0) return;
    const { repo, head } = await this.repos.fresh(row);
    for (const s of shares) this.setShareHealth(s, head !== null && (await repo.listTree(head, s.path)).length > 0);
  }

  /**
   * docs/design/sync.md, Rules for edge cases, "The owner renames or moves a
   * shared folder". The commits of a recipient never remove the folder
   * (would_empty_share). Thus a missing folder always means that the owner
   * moved or deleted it.
   */
  private setShareHealth(share: ShareRow, present: boolean): void {
    if (!present && share.state === 'active') setShareHealth(this.db, share.id, 'broken');
    if (present && share.state === 'broken') setShareHealth(this.db, share.id, 'active');
  }

  private subtreeKey(r: ResolvedMount): string {
    return `${r.repo.id}:${r.prefix}:${[...r.excluded].sort().join('/')}`;
  }
}
