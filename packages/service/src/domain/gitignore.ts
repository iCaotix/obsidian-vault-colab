import { createHash } from 'node:crypto';
import { HttpError } from '../errors.ts';
import { ignoredPaths, isGitignore, requireSmallRules } from '../git/gitignore.ts';
import type { BareRepo, TreeEntry } from '../git/repo.ts';
import { Slots } from '../ratelimit.ts';
import type { RepoManager } from '../repos.ts';
import type { Mounts, ResolvedMount } from './mounts.ts';

// The .gitignore files of the working copy, for a mount (docs/design/gitignore.md).

/**
 * The limits on concurrent checks: for each user, and for all users. A check
 * uses memory for its git process and for its temporary folder.
 */
const CHECKS = [2, 4] as const;

export class GitignoreRules {
  private readonly repos: RepoManager;
  private readonly mounts: Mounts;
  /** The .gitignore files of the last known commit of each repo. */
  private readonly files = new Map<number, { commit: string; files: TreeEntry[] }>();
  private readonly checks = new Slots<number>(...CHECKS);

  constructor(repos: RepoManager, mounts: Mounts) {
    this.repos = repos;
    this.mounts = mounts;
  }

  /** The files that have an effect in the mount: in it, and in the folders above it. */
  private async inEffect(r: ResolvedMount, repo: BareRepo, commit: string): Promise<TreeEntry[]> {
    let known = this.files.get(r.repo.id);
    if (known?.commit !== commit) {
      const files = (await repo.listTree(commit)).filter((e) => isGitignore(e.path));
      known = { commit, files };
      this.files.set(r.repo.id, known);
    }
    const folder = (path: string) => path.slice(0, path.lastIndexOf('/') + 1);
    return known.files.filter((e) => e.path.startsWith(r.prefix) || r.prefix.startsWith(folder(e.path)));
  }

  /**
   * A value that changes with the rules, or null if there are none. It tells a
   * recipient nothing about the patterns of the owner.
   */
  async version(r: ResolvedMount, repo: BareRepo, commit: string | null): Promise<string | null> {
    const files = commit ? await this.inEffect(r, repo, commit) : [];
    if (files.length === 0) return null;
    const hash = createHash('sha256');
    for (const { path, sha } of files) hash.update(`${path}\0${sha}\n`);
    return hash.digest('hex').slice(0, 16);
  }

  /** The mount paths that the rules ignore. A file in the working copy is never ignored, as a tracked file in Git. */
  async ignored(r: ResolvedMount, userId: number, mountPaths: readonly string[]): Promise<string[]> {
    // The device read the tree immediately before this. Thus there is no fetch and no lock.
    const work = this.repos.lastWorkOf(r.repo.id);
    const clone = work ? this.repos.readOnly(r.repo) : null;
    const { repo, head } = clone ? { repo: clone, head: work } : await this.repos.fresh(r.repo);
    if (!head) return [];
    const files = await this.inEffect(r, repo, head);
    if (files.length === 0) return [];
    requireSmallRules(files);
    const inMount = mountPaths.filter((p) => !this.mounts.isExcluded(r, p));
    const byRepoPath = new Map(inMount.map((p) => [this.mounts.toRepo(r, p), p]));
    const tracked = await repo.entriesAt(head, [...byRepoPath.keys()]);
    const untracked = [...byRepoPath.keys()].filter((p) => !tracked.has(p));
    const done = this.checks.take(userId);
    if (!done) throw new HttpError(429, 'rate_limited', 'too many concurrent checks', { retry_after: 3 });
    try {
      const texts = await repo.readBlobs(files.map((e) => e.sha));
      const rules = new Map(files.map((e) => [e.path, (texts.get(e.sha)?.toString('utf8') ?? '').normalize('NFC')]));
      const ignored = await ignoredPaths(repo.dir, rules, untracked);
      return untracked.filter((p) => ignored.has(p)).map((p) => byRepoPath.get(p)!);
    } finally {
      done();
    }
  }
}
