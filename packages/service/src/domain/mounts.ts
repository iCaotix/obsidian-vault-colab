import {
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
import type { RepoManager, RepoRow } from '../repos.ts';
import { isRepoOwner } from '../store/owners.ts';
import type { MountRow, ShareRow } from '../store/rows.ts';

// Mounts under the access rules (design doc: Access rules and security): who
// reaches which part of which repo through a mount, and what a mount holds at
// the repo's current head. Every route that reads or writes notes goes
// through here, before it touches a clone.

/** A mount resolved for one user: the repo, the part of it the mount reaches, and how. */
export interface ResolvedMount {
  repo: RepoRow;
  /** Repo path of the shared folder, with its trailing slash; '' for a root mount. */
  prefix: string;
  mode: ShareMode;
  /** Root mounts: top-level folders that belong to share mounts, lower case. */
  excluded: Set<string>;
  /** Share mounts: the share, whose folder must exist. */
  share: ShareRow | null;
}

const SHARE_PAUSED = "the shared folder is missing from the owner's repo; the share is paused";

/**
 * A share mount's folder name: one segment, and not a dot-folder. A mount
 * named `.obsidian` would drop the shared notes into the config folder and
 * stop the root mount from syncing it; `.trash` and the like are no better.
 */
export function mountName(raw: string): string {
  const name = normalizeRelPath(raw.trim());
  if (name.includes('/')) throw badRequest('a mount name is a single folder name');
  if (name.startsWith('.')) throw badRequest('a mount name cannot start with "."');
  return name;
}

/** Live editing is for Markdown notes only. */
export const isMarkdown = (path: string) => path.toLowerCase().endsWith('.md');

export class Mounts {
  private readonly db: Db;
  private readonly repos: RepoManager;
  /**
   * Blob shas in a mount's subtree at a head, for the blob check (Access
   * rules, step 5). A tree read fills it, so the blob reads of a sync that
   * follow cost one ls-tree per head, not one per file. Least recently used
   * entries go first.
   */
  private readonly subtrees = new Map<string, Set<string>>();

  constructor(db: Db, repos: RepoManager) {
    this.db = db;
    this.repos = repos;
  }

  // --- a vault's mounts and their names ----------------------------------------

  /** A mount of one of the user's vaults, or 404: nobody can probe other people's mounts. */
  own(mountId: number, userId: number): MountRow & { user_id: number } {
    const m = this.db.get<MountRow & { user_id: number }>(
      'SELECT m.*, v.user_id FROM mounts m JOIN vaults v ON v.id = m.vault_id WHERE m.id = ?',
      mountId,
    );
    if (!m || m.user_id !== userId) throw notFound();
    return m;
  }

  share(shareId: number): ShareRow | undefined {
    return this.db.get<ShareRow>('SELECT * FROM shares WHERE id = ?', shareId);
  }

  /** The vault's top-level folders that are mounts of their own: shares, and shares from peers. */
  shareMountNames(vaultId: number): string[] {
    return this.db
      .all<{ name: string }>("SELECT name FROM mounts WHERE vault_id = ? AND kind IN ('share', 'remote')", vaultId)
      .map((m) => m.name);
  }

  rootRepoOf(vaultId: number): RepoRow | undefined {
    const m = this.db.get<MountRow>("SELECT * FROM mounts WHERE vault_id = ? AND kind = 'root'", vaultId);
    return m?.repo_id ? this.repos.row(m.repo_id) : undefined;
  }

  /** A repo's top-level folders at its head, lower case. */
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
   * A share mount's folder must not be another mount's, nor a top-level
   * folder of the vault's repo; in any letter case. `current` is the name a
   * mount being renamed has now, which it may keep.
   */
  async checkName(vaultId: number, name: string, current: string | null = null): Promise<void> {
    const lower = name.toLowerCase();
    const taken = this.shareMountNames(vaultId).filter((n) => n !== current);
    if (taken.some((n) => n.toLowerCase() === lower)) throw conflict('name_clash');
    const root = this.rootRepoOf(vaultId);
    if (root && (await this.topLevelFolders(root)).has(lower)) {
      throw conflict('name_clash', `the vault already has a top-level folder ${name}`);
    }
  }

  /**
   * Make a repo a vault's root mount: refused while a share mount of the
   * vault is named like a top-level folder of the repo, whose files would
   * land in the share's folder.
   */
  async checkRoot(vaultId: number, repo: RepoRow): Promise<void> {
    const folders = await this.topLevelFolders(repo);
    const clash = this.shareMountNames(vaultId).find((n) => folders.has(n.toLowerCase()));
    if (clash) throw conflict('name_clash', `the repo has a top-level folder named like the mount ${clash}`);
  }

  // --- the access rules ----------------------------------------------------------

  /**
   * Access rules, steps 1 to 3: the mount must be one of the user's vaults';
   * a root mount needs the user to own its repo, a share mount an active (or
   * broken) share to them. A share from a peer lives on the peer: this
   * service serves nothing of it.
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
    // A broken share still resolves: tree() decides whether it has recovered.
    if (share.recipient_id !== userId || (share.state !== 'active' && share.state !== 'broken')) {
      throw new HttpError(410, 'mount_gone', `the share is ${share.state}`);
    }
    return { repo: this.repos.row(share.repo_id)!, prefix: share.path, mode: share.mode, excluded: new Set(), share };
  }

  /** Access rules, step 3: a write needs a read-write mount. */
  requireWritable(r: ResolvedMount): void {
    if (r.mode !== 'rw') throw forbidden('the share is read-only');
  }

  /** A share whose folder is missing pauses: nothing is saved, reverted or edited live through it. */
  requireActiveShare(r: ResolvedMount): void {
    if (r.share && r.share.state !== 'active') throw conflict('share_broken', SHARE_PAUSED);
  }

  /** A mount path in a top-level folder that is a share mount of the vault: not the root mount's. */
  isExcluded(r: ResolvedMount, mountPath: string): boolean {
    const top = topLevelFolder(mountPath);
    return top !== null && r.excluded.has(top.toLowerCase());
  }

  /** Selects the repo paths in a mount, and of those only `paths` (mount paths) when given. */
  inMount(r: ResolvedMount, paths?: readonly string[]): (repoPath: string) => boolean {
    const wanted = paths ? new Set(paths) : null;
    return (path) => {
      const p = toMountPath(r.prefix, path);
      return p !== null && !this.isExcluded(r, p) && (wanted === null || wanted.has(p));
    };
  }

  /** A mount path, as the repo path it stands for; refused for a share mount's folder in a root mount. */
  toRepo(r: ResolvedMount, mountPath: string): string {
    const p = normalizeRelPath(mountPath);
    if (this.isExcluded(r, p)) throw badRequest(`${p} belongs to a share mount`);
    return toRepoPath(r.prefix, p);
  }

  /** The repo path a mount path stands for, when the mount reaches it as a live note; else null. */
  livePath(r: ResolvedMount, mountPath: string): string | null {
    if (r.share && r.share.state !== 'active') return null;
    if (!isMarkdown(mountPath) || this.isExcluded(r, mountPath)) return null;
    return toRepoPath(r.prefix, mountPath);
  }

  // --- what a mount holds ----------------------------------------------------------

  /**
   * The mount's files at the working copy's head, as mount paths, and its
   * unsaved paths. Never an empty tree for a share whose folder is missing:
   * the recipient's sync would read it as "everything was deleted".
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
      this.subtrees.set(this.subtreeKey(r, head), new Set(files.map((f) => f.sha)));
      if (this.subtrees.size > 200) this.subtrees.delete(this.subtrees.keys().next().value!);
    }
    return { repo, head, files, unsaved };
  }

  /** The blob shas the mount may read at its current head, from the cache when it has them. */
  async shas(r: ResolvedMount): Promise<{ repo: BareRepo; shas: Set<string> }> {
    const { repo, head } = await this.repos.fresh(r.repo);
    const key = head ? this.subtreeKey(r, head) : null;
    const cached = key ? this.subtrees.get(key) : undefined;
    if (key && cached) {
      this.subtrees.delete(key);
      this.subtrees.set(key, cached);
      return { repo, shas: cached };
    }
    const tree = await this.tree(r);
    return { repo: tree.repo, shas: new Set(tree.files.map((f) => f.sha)) };
  }

  /** The working copy's unsaved changes in the mount, with repo paths. */
  async unsaved(r: ResolvedMount): Promise<TreeChange[]> {
    const { unsaved } = await this.repos.fresh(r.repo);
    const keep = this.inMount(r);
    return unsaved.filter((ch) => keep(ch.path));
  }

  /** Unsaved renames with both paths in the mount, Git finding them by content: new mount path to old. */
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

  /** Mount paths with the other half of each rename among them: a rename is saved or reverted whole. */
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

  // --- share health ------------------------------------------------------------------

  /** Re-check every accepted share of a repo after its head moved. */
  async refreshShares(row: RepoRow): Promise<void> {
    const shares = this.db.all<ShareRow>(
      "SELECT * FROM shares WHERE repo_id = ? AND state IN ('active', 'broken')",
      row.id,
    );
    if (shares.length === 0) return;
    const { repo, head } = await this.repos.fresh(row);
    for (const s of shares) this.setShareHealth(s, head !== null && (await repo.listTree(head, s.path)).length > 0);
  }

  /**
   * Design doc: "Owner renames or moves a shared folder". A share whose folder
   * is missing at the head is broken, and recovers when the folder is back.
   * The folder never vanishes from a recipient's own commits (would_empty_share),
   * so an empty prefix always means the owner's side moved or deleted it.
   */
  private setShareHealth(share: ShareRow, present: boolean): void {
    if (!present && share.state === 'active') this.db.run("UPDATE shares SET state = 'broken' WHERE id = ?", share.id);
    if (present && share.state === 'broken') this.db.run("UPDATE shares SET state = 'active' WHERE id = ?", share.id);
  }

  private subtreeKey(r: ResolvedMount, head: string): string {
    return `${r.repo.id}:${head}:${r.prefix}:${[...r.excluded].sort().join('/')}`;
  }
}
