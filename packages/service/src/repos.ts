import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { gitBlobSha, type RepoInfo, type RepoLfsInfo, type RepoState, type UnsavedChanger } from '@vault-collab/shared';
import type { Config } from './config.ts';
import { type Db, now } from './db.ts';
import { errorText, HttpError } from './errors.ts';
import { type RepoAuth, runSsh } from './git/auth.ts';
import { type CheckedChange, KeyedMutex } from './git/commit.ts';
import { GitError, git } from './git/exec.ts';
import { LOST_REF } from './git/history.ts';
import { allowedHosts, privateHostProblem, repoHost, repoUrlProblem } from './git/hosts.ts';
import { LfsClient, lfsEndpoint } from './git/lfs.ts';
import {
  BareRepo,
  contentSize,
  fileCount,
  HOST_WORK_REF,
  type Identity,
  PushRejectedError,
  type TreeChange,
  WORK_REF,
} from './git/repo.ts';
import { parseSshTarget, scanHostKeys } from './git/ssh.ts';
import { currentWork, followBranch, revert, save, stage, unsavedChanges, type WorkCopy } from './git/work.ts';
import { lfsAttributes, RepoLfs, withLfsTypes } from './lfs.ts';
import { decryptSecret } from './security.ts';
import { type FileDate, fileDate, fileDates, forgetFileDate, setFileDate } from './store/file-dates.ts';
import { resetLfsUploads } from './store/lfs.ts';
import { ownerNames } from './store/owners.ts';
import { clearRepoDetail, repoById, setHostKey, setKnownHead, setRepoDetail, setRepoState } from './store/repos.ts';
import type { RepoRow } from './store/rows.ts';
import { userById } from './store/users.ts';
import {
  changeBytes,
  changedMost,
  changersOf,
  changeTimes,
  forgetChanges,
  recordChange,
} from './store/work-changes.ts';
import { WorkBackups } from './work-backups.ts';

export /** The file that tells which paths go to Git LFS. */
const ATTRIBUTES_FILE = '.gitattributes';

/** The start of the note after a rejected push. The next successful save removes the note. */
const SAVE_NOTE = 'the last save was not successful';

const PROBE_REF = 'refs/vault-collab/probe';

/** `live` is for a live note. */
export interface WorkMove {
  repoId: number;
  before: string | null;
  after: string | null;
  live: boolean;
}

/** Owns the bare clones. Each operation on a repo runs with its lock. Thus fetches and commits never overlap. */
export class RepoManager {
  private readonly mutex = new KeyedMutex();
  private readonly lastFetch = new Map<number, number>();
  private readonly lastRenames = new Map<number, { work: string; renames: ReadonlyMap<string, string> }>();
  private readonly db: Db;
  private readonly config: Config;
  readonly backups: WorkBackups;

  constructor(db: Db, config: Config) {
    this.db = db;
    this.config = config;
    this.backups = new WorkBackups(db, config.workBackupMs, this);
  }

  row(id: number): RepoRow | undefined {
    return repoById(this.db, id);
  }

  async info(row: RepoRow): Promise<RepoInfo> {
    const owners = ownerNames(this.db, row.id);
    return {
      id: row.id,
      url: row.url,
      branch: row.branch,
      auth_kind: row.auth_kind,
      public_key: row.public_key,
      state: row.state,
      state_detail: row.state_detail,
      size_bytes: row.size_bytes,
      size_alert_step: row.size_alert_step,
      autosave: row.autosave,
      autosave_idle_minutes: row.autosave_idle_minutes,
      ignore: row.ignore,
      owners,
      lfs: await this.lfsInfo(row),
    };
  }

  private dir(id: number): string {
    return join(this.config.clonesDir, `${id}.git`);
  }

  private auth(row: RepoRow): RepoAuth {
    if (row.auth_kind === 'none') return { kind: 'none' };
    if (!row.secret_enc) throw new HttpError(409, 'repo_unverified', 'the repo has no credential');
    const secret = decryptSecret(this.config.masterKey, row.secret_enc);
    if (row.auth_kind === 'ssh') return { kind: 'ssh', privateKey: secret, knownHosts: row.host_key ?? '' };
    const { username, token } = JSON.parse(secret) as { username: string; token: string };
    return { kind: 'https', username, token };
  }

  private readonly lfsViews = new Map<number, RepoLfs>();

  /** Git LFS of the repo (docs/design/git-lfs.md). One for each repo, because it keeps the pointers in memory. */
  private lfsOf(row: RepoRow): RepoLfs {
    let lfs = this.lfsViews.get(row.id);
    if (!lfs) {
      lfs = new RepoLfs(this.db, row.id, this.dir(row.id), {
        client: async (operation) => {
          const current = this.row(row.id) ?? row;
          const auth = this.auth(current);
          const endpoint = await lfsEndpoint(current.url, auth, operation, (args) => runSsh(auth, args));
          const allowed = allowedHosts(this.config.privateGitHosts);
          // A repo without a credential is a local test remote, which has no check of its host either.
          const hostProblem =
            current.auth_kind === 'none' ? async () => null : (host: string) => privateHostProblem(host, allowed);
          return new LfsClient(endpoint, { hostProblem });
        },
        missing: (paths, detail) => {
          const names = paths.slice(0, 5).join(', ') + (paths.length > 5 ? ` and ${paths.length - 5} more` : '');
          setRepoDetail(this.db, row.id, `Git LFS does not give the content of ${names}: ${detail}`);
        },
      });
      this.lfsViews.set(row.id, lfs);
    }
    return lfs;
  }

  private async open(row: RepoRow): Promise<BareRepo> {
    const dir = this.dir(row.id);
    if (existsSync(dir)) {
      const repo = new BareRepo(dir, row.branch, this.auth(row));
      repo.lfs = this.lfsOf(row);
      return repo;
    }
    await mkdir(this.config.clonesDir, { recursive: true });
    const repo = await BareRepo.clone(row.url, dir, row.branch, this.auth(row));
    repo.lfs = this.lfsOf(row);
    const backup = await repo.resolve(HOST_WORK_REF);
    await repo.lfs.afterFetch([await repo.head(), backup]);
    // The clone was lost. The working copy comes back from its backup on the host.
    if (backup && !(await repo.resolve(WORK_REF))) {
      await repo.setRef(WORK_REF, backup);
      console.warn(`repo ${row.id}: the working copy is restored from the backup on the host`);
    }
    return repo;
  }

  /**
   * A stop during a verify leaves the clone with the working copy at a different
   * name. Use this when the service starts, before it accepts requests.
   */
  async recoverClones(): Promise<void> {
    if (!existsSync(this.config.clonesDir)) return;
    const dirs = new Set(
      (await readdir(this.config.clonesDir)).map((name) => /^(\d+\.git)\.(previous|discarded)$/.exec(name)?.[1]),
    );
    for (const name of dirs) {
      if (name && (await restorePrevious(join(this.config.clonesDir, name)))) {
        console.warn(`${name}: the service stopped during a verify. The clone from before the verify is back`);
      }
    }
  }

  private setState(id: number, state: RepoState, detail: string | null): void {
    setRepoState(this.db, id, state, detail);
  }

  private async recordHead(id: number, repo: BareRepo, head: string | null): Promise<void> {
    const size = await repo.packedSize();
    setKnownHead(this.db, id, head, size);
    this.lastFetch.set(id, Date.now());
  }

  private readonly headListeners = new Set<(repoId: number) => void>();
  private readonly lastWork = new Map<number, string | null>();

  /** The listener runs with the lock of the repo. Thus it must not wait for the repo. */
  onHeadChange(listener: (repoId: number) => void): void {
    this.headListeners.add(listener);
  }

  /** The last known commit, without the lock and without Git. */
  lastWorkOf(repoId: number): string | null {
    return this.lastWork.get(repoId) ?? null;
  }

  private readonly moveListeners = new Set<(move: WorkMove) => void>();

  /** The listener gets the commits before and after the change. It runs with the lock. */
  onWorkMove(listener: (move: WorkMove) => void): void {
    this.moveListeners.add(listener);
  }

  private noteWork(id: number, commit: string | null, live = false): void {
    const before = this.lastWork.get(id);
    if (before === commit) return;
    this.lastWork.set(id, commit);
    for (const listener of this.headListeners) listener(id);
    for (const listener of this.moveListeners) listener({ repoId: id, before: before ?? null, after: commit, live });
  }

  /**
   * Reads the current clone without the lock, because commits never change. Null
   * when there is no answer. The caller then uses all the paths.
   */
  async changedPaths(repoId: number, before: string | null, after: string | null): Promise<string[] | null> {
    const row = this.row(repoId);
    if (!row || !before || !after || !existsSync(this.dir(repoId))) return null;
    try {
      const repo = new BareRepo(this.dir(repoId), row.branch, { kind: 'none' });
      return (await repo.diff(before, after)).map((c) => c.path);
    } catch {
      return null;
    }
  }

  private get ident(): Identity {
    return { name: 'Vault Collab', email: `noreply@${this.config.publicHost}` };
  }

  /** For the name of a conflict copy. */
  private changedMost(repoId: number, path: string): string {
    return changedMost(this.db, repoId, path) ?? 'unsaved';
  }

  /** If the branch is missing, the working copy does not change. The caller has the lock. */
  private async work(row: RepoRow, repo: BareRepo, head: string | null): Promise<WorkCopy> {
    let work = await currentWork(repo, head, this.ident);
    if (head !== null && work.base !== head) {
      work = await followBranch(repo, work, head, {
        ident: this.ident,
        label: (p) => this.changedMost(row.id, p),
        now: new Date(),
      });
      this.backups.schedule(row.id);
    }
    this.noteWork(row.id, work.commit);
    return work;
  }

  /** docs/design/accounts.md, Connecting a repo, step 4. */
  async verify(row: RepoRow, acceptHistory = false): Promise<RepoRow> {
    return this.mutex.run(String(row.id), async () => {
      const bad = repoUrlProblem(row.url, row.auth_kind);
      if (bad) {
        this.setState(row.id, 'unverified', bad);
        throw new HttpError(400, 'bad_request', bad);
      }
      const host = repoHost(row.url, row.auth_kind);
      const problem = host && (await privateHostProblem(host, allowedHosts(this.config.privateGitHosts)));
      if (problem) {
        this.setState(row.id, 'unverified', problem);
        throw new HttpError(400, 'private_host', problem);
      }
      if (row.auth_kind === 'ssh') {
        const target = parseSshTarget(row.url);
        if (!target) throw new HttpError(400, 'bad_request', 'this is not an SSH URL');
        try {
          const hostKey = await scanHostKeys(target);
          setHostKey(this.db, row.id, hostKey);
          row = { ...row, host_key: hostKey };
        } catch (e) {
          this.setState(row.id, 'unreachable', errorText(e));
          throw new HttpError(502, 'unreachable', errorText(e));
        }
      }
      // The host can be a different one, which does not have the LFS objects yet.
      resetLfsUploads(this.db, row.id);
      this.lfsViews.delete(row.id);
      // The old clone contains the working copy, which goes into the new clone.
      // Later, the working copy follows the head of the new branch.
      const dir = this.dir(row.id);
      const previous = previousOf(dir);
      await restorePrevious(dir);
      if (existsSync(dir)) await rename(dir, previous);
      let repo: BareRepo;
      try {
        repo = await this.open(row);
        if (existsSync(previous)) {
          const old = new BareRepo(previous, row.branch, { kind: 'none' });
          for (const ref of [WORK_REF, LOST_REF]) {
            if (await old.resolve(ref))
              await git(['fetch', '--quiet', '--no-tags', previous, `+${ref}:${ref}`], { cwd: dir });
          }
          // The LFS objects of unsaved files are only in the clone.
          const objects = join(previous, 'lfs', 'objects');
          if (existsSync(objects)) await cp(objects, join(dir, 'lfs', 'objects'), { recursive: true, force: false });
        }
      } catch (e) {
        await rm(dir, { recursive: true, force: true });
        if (existsSync(previous)) await rename(previous, dir);
        this.setState(row.id, 'unreachable', errorText(e));
        throw new HttpError(502, 'unreachable', errorText(e));
      }
      await discardPrevious(dir);
      try {
        await repo.probePush(PROBE_REF);
      } catch (e) {
        this.setState(row.id, 'no_push', errorText(e));
        throw new HttpError(502, 'no_push', errorText(e));
      }
      const head = await repo.head();
      let note: string | null = null;
      // docs/design/sync.md, Rules for edge cases, "Repo moves to another
      // host".
      const known = row.known_head;
      if (known && head !== known) {
        if (!head) {
          // If the service accepts an empty branch, all the devices delete their files.
          const detail = 'the repo is empty, but it had commits the last time that the service saw it';
          this.setState(row.id, 'unverified', detail);
          throw new HttpError(
            409,
            'history_missing',
            `${detail}. First push the old history to it, or connect it as a new repo.`,
          );
        }
        if (!(await repo.isAncestor(known, head))) {
          const detail = `${known.slice(0, 12)}, the last commit that the service saw, is not in the history of this repo`;
          if (!acceptHistory) {
            this.setState(row.id, 'unverified', detail);
            throw new HttpError(409, 'history_mismatch', detail);
          }
          note = `history replaced at ${now()}: ${detail}`;
          console.warn(`repo ${row.id}: ${note}`);
        }
      }
      await this.recordHead(row.id, repo, head);
      this.setState(row.id, 'ok', note);
      return this.row(row.id)!;
    });
  }

  /**
   * A maximum of one fetch in each fetch interval (docs/design/working-copy.md,
   * Syncing against it). If there is no connection to the host, the service
   * uses the branch head of the clone. `head` is the commit of the working
   * copy.
   */
  async fresh(row: RepoRow): Promise<{ repo: BareRepo; head: string | null; unsaved: TreeChange[] }> {
    return this.mutex.run(String(row.id), async () => {
      const repo = await this.openOrFail(row);
      let head = await repo.head();
      const last = this.lastFetch.get(row.id) ?? 0;
      if (Date.now() - last >= this.config.fetchIntervalMs) {
        try {
          head = await this.fetch(row, repo);
        } catch (e) {
          // Continue with the working copy while there is one.
          if (!(e instanceof HttpError && e.code === 'branch_missing' && (await repo.resolve(WORK_REF)))) throw e;
          head = null;
        }
      }
      const work = await this.work(row, repo, head);
      return { repo, head: work.commit, unsaved: await unsavedChanges(repo, work) };
    });
  }

  /** Throws `unreachable` or `branch_missing`. */
  private async fetch(row: RepoRow, repo: BareRepo): Promise<string | null> {
    let head: string | null;
    try {
      head = await repo.fetch();
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      this.setState(row.id, 'unreachable', errorText(e));
      this.lastFetch.set(row.id, Date.now());
      if (!(await repo.resolve(WORK_REF)) && !(await repo.head()))
        throw new HttpError(502, 'unreachable', errorText(e));
      return repo.head();
    }
    await this.checkHistory(row.id, repo, head);
    await this.recordHead(row.id, repo, head);
    if (this.row(row.id)?.state === 'unreachable') this.setState(row.id, 'ok', null);
    return head;
  }

  /**
   * `by` is the user who sent the changes. For a live note, it is the number of
   * bytes that each person typed. Returns the commit of the working copy. Throws
   * ConflictError when an expected sha is not correct.
   */
  async stage(
    row: RepoRow,
    changes: readonly CheckedChange[],
    by: number | ReadonlyMap<number, number>,
    opts: { live?: boolean } = {},
  ): Promise<string> {
    return this.mutex.run(String(row.id), async () => {
      const repo = await this.openOrFail(row);
      return this.stageLocked(row, repo, changes, by, opts);
    });
  }

  /**
   * The same for changes that depend on the working copy. `plan` runs with the
   * lock and gets the commit of the working copy.
   */
  async restage(
    row: RepoRow,
    by: number,
    plan: (repo: BareRepo, work: string) => Promise<readonly CheckedChange[]>,
  ): Promise<string | null> {
    return this.mutex.run(String(row.id), async () => {
      const repo = await this.openOrFail(row);
      const work = await this.work(row, repo, await repo.head());
      const changes = work.commit ? await plan(repo, work.commit) : [];
      return changes.length > 0 ? this.stageLocked(row, repo, changes, by) : work.commit;
    });
  }

  /** The caller has the lock of the repo. */
  private async stageLocked(
    row: RepoRow,
    repo: BareRepo,
    changes: readonly CheckedChange[],
    by: number | ReadonlyMap<number, number>,
    opts: { live?: boolean } = {},
  ): Promise<string> {
    const work = await stage(repo, await this.work(row, repo, await repo.head()), changes, this.ident);
    const at = now();
    const dates = await this.datesOf(row.id, changes, Date.parse(at));
    this.db.tx(() => {
      for (const c of changes) {
        if (c.op === 'delete') forgetFileDate(this.db, row.id, c.path);
        if (c.op === 'rename') forgetFileDate(this.db, row.id, c.fromPath);
      }
      for (const date of dates) setFileDate(this.db, row.id, date);
      for (const c of changes) {
        const sent = 'content' in c && c.content ? contentSize(c.content) : 1;
        const people = typeof by === 'number' ? new Map([[by, sent]]) : by;
        const paths = c.op === 'rename' ? [c.fromPath, c.path] : [c.path];
        for (const path of paths)
          for (const [userId, bytes] of people) recordChange(this.db, row.id, path, userId, Math.max(bytes, 1), at);
      }
    });
    this.noteWork(row.id, work.commit, opts.live);
    this.backups.schedule(row.id);
    return work.commit!;
  }

  /** The clock of a device can be incorrect. Thus no date is after `now`. */
  private async datesOf(repoId: number, changes: readonly CheckedChange[], now: number): Promise<FileDate[]> {
    const dates: FileDate[] = [];
    for (const c of changes) {
      if (c.op === 'delete') continue;
      const { content, path } = c;
      const sha = !content ? c.op === 'rename' && c.sha : 'sha' in content ? content.sha : await gitBlobSha(content);
      // The content did not change, for example when a file moves into Git LFS.
      if (!sha || (c.op === 'update' && sha === c.sha)) continue;
      const moved = c.op === 'rename' && !content ? fileDate(this.db, repoId, c.fromPath) : undefined;
      dates.push({ path, sha, mtime: Math.min(c.mtime ?? (moved?.sha === sha ? moved.mtime : now), now) });
    }
    return dates;
  }

  /**
   * The time of the last change of each file, in milliseconds, by its repo path
   * (docs/design/working-copy.md, Dates of the files). `head` is the commit of
   * the working copy with these files. Without the lock.
   */
  async dates(
    row: RepoRow,
    repo: BareRepo,
    head: string,
    files: readonly { path: string; sha: string }[],
    unsaved: ReadonlySet<string>,
  ): Promise<Map<string, number>> {
    const dates = new Map<string, number>();
    const known = fileDates(this.db, row.id);
    const missing = new Map<string, string>();
    for (const { path, sha } of files) {
      // Git can have two forms of one name in Unicode. The first one gives the date.
      if (dates.has(path) || missing.has(path)) continue;
      const date = known.get(path);
      if (date?.sha === sha) dates.set(path, date.mtime);
      else missing.set(path, sha);
    }
    if (missing.size === 0) return dates;
    const saved = [...missing.keys()].filter((path) => !unsaved.has(path));
    const commits = await repo.lastChanges(head, saved);
    const changed = changeTimes(this.db, row.id);
    const latest = Date.now();
    this.db.tx(() => {
      for (const [path, sha] of missing) {
        // The service made this version, for example a merge, or no commit has the path.
        const mtime = Math.min(commits.get(path) ?? changed.get(path) ?? latest, latest);
        dates.set(path, mtime);
        setFileDate(this.db, row.id, { path, sha, mtime });
      }
    });
    return dates;
  }

  /** Git LFS of the working copy (docs/design/git-lfs.md), without the lock. Null when the repo does not use it. */
  async lfsInfo(row: RepoRow): Promise<RepoLfsInfo | null> {
    const repo = this.readOnly(row);
    if (!repo) return null;
    try {
      const commit = this.lastWorkOf(row.id) ?? (await repo.resolve(WORK_REF)) ?? (await repo.head());
      return commit ? await this.lfsOf(row).summary(repo, commit) : null;
    } catch (e) {
      // A clone that is not complete, for example during its first verify, must not stop GET /me.
      if (e instanceof GitError) return null;
      throw e;
    }
  }

  /**
   * Sets the file types for LFS, or LFS to off with null (docs/design/git-lfs.md).
   * The new .gitattributes and the files that move into LFS or out of it are one
   * unsaved change by `userId`.
   */
  async setLfsTypes(row: RepoRow, types: readonly string[] | null, userId: number): Promise<void> {
    await this.mutex.run(String(row.id), async () => {
      const repo = await this.openOrFail(row);
      const work = await this.work(row, repo, await repo.head());
      if (!work.commit) throw new HttpError(409, 'repo_empty', 'the repo has no files yet');
      const before = await repo.entriesAt(work.commit, [ATTRIBUTES_FILE, '.lfsconfig']);
      const attributes = before.get(ATTRIBUTES_FILE);
      const text = attributes ? (await repo.readBlob(attributes.sha)).toString('utf8') : '';
      const files = await repo.lfsFiles(work.commit);
      const current = lfsAttributes(text);
      if (types !== null && current.types.length === 0 && current.other.length === 0) {
        if (before.has('.lfsconfig')) {
          throw new HttpError(409, 'lfs_config', 'the repo has a .lfsconfig, which can name a different LFS server');
        }
        try {
          await (await this.lfsOf(row).client('download')).probe();
        } catch (e) {
          throw new HttpError(502, 'lfs_unsupported', `the host does not accept Git LFS: ${errorText(e)}`);
        }
      }
      if (types === null) {
        const inLfs = files.filter((f) => f.pointer).length;
        if (current.other.length === 0 && inLfs > 0) {
          throw new HttpError(409, 'lfs_in_use', `${inLfs} files are in LFS. First remove their types, or delete them`);
        }
      }
      const next = withLfsTypes(text, types ?? []);
      if (next === text) return;
      const changes: CheckedChange[] = [];
      const content = new TextEncoder().encode(next);
      if (attributes && next === '') changes.push({ op: 'delete', path: ATTRIBUTES_FILE, sha: attributes.sha });
      else if (attributes) changes.push({ op: 'update', path: ATTRIBUTES_FILE, sha: attributes.sha, content });
      else changes.push({ op: 'create', path: ATTRIBUTES_FILE, content });
      // The paths in LFS with the new .gitattributes, from a commit that is not kept.
      const trial = await repo.buildCommit({
        parent: work.base,
        from: work.commit,
        changes: [
          next === '' ? { op: 'delete', path: ATTRIBUTES_FILE } : { op: 'upsert', path: ATTRIBUTES_FILE, content },
        ],
        author: this.ident,
        committer: this.ident,
        message: 'LFS',
      });
      const lfs = await this.lfsOf(row).lfsPaths(
        trial,
        files.map((f) => f.gitPath),
      );
      for (const f of files) {
        if (lfs.has(f.gitPath) === f.pointer) continue;
        if (!lfs.has(f.gitPath) && f.size > this.config.maxFileBytes) {
          throw new HttpError(
            409,
            'lfs_too_large',
            `${f.path} is larger than the maximum file size and must stay in LFS`,
          );
        }
        changes.push({ op: 'update', path: f.path, sha: f.sha, content: { sha: f.sha, size: f.size } });
      }
      await this.stageLocked(row, repo, changes, userId);
    });
  }

  /**
   * Commits the unsaved changes of the paths that `select` accepts
   * (docs/design/working-copy.md, Save). `saver` is null for an automatic save.
   * If `message` contains text, it replaces the default message of the commit.
   */
  async save(
    row: RepoRow,
    select: (path: string) => boolean,
    saver: { username: string; author_name: string; author_email: string } | null,
    message?: string,
  ): Promise<{ head: string | null; saved: number; commit: string | null }> {
    return this.mutex.run(String(row.id), async () => {
      const repo = await this.openOrFail(row);
      let rejected = null as { head: string | null; text: string } | null;
      for (let attempt = 1; attempt <= 4; attempt++) {
        const head = await this.fetch(row, repo);
        // The branch did not move. Thus the host has a different reason, and a new attempt has the same result.
        if (rejected?.head === head) break;
        if (this.row(row.id)?.state === 'unreachable') {
          throw new HttpError(502, 'unreachable', 'there is no connection to the Git host. The changes stay unsaved');
        }
        const work = await this.work(row, repo, head);
        const changes = (await unsavedChanges(repo, work)).filter((c) => select(c.path));
        if (changes.length === 0) return { head: work.commit, saved: 0, commit: null };

        const people = this.changedBy(row.id, new Set(changes.map((c) => c.path)));
        const [main, ...others] = people;
        const author: Identity = main
          ? { name: main.author_name, email: main.author_email }
          : saver
            ? { name: saver.author_name, email: saver.author_email }
            : this.ident;
        const n = fileCount(changes, await this.renames(row.id, repo, work.commit!));
        const files = `${n} ${n === 1 ? 'file' : 'files'}`;
        const own = message?.replace(/\r\n?/g, '\n').trim();
        const subject = own
          ? own
          : head === null
            ? 'Initial import'
            : saver
              ? `${saver.username}: saved ${files} via Vault Collab`
              : `${main?.username ?? 'Vault Collab'}: ${files} saved automatically via Vault Collab`;
        const trailers = others.map((u) => `Co-authored-by: ${u.author_name} <${u.author_email}>`).join('\n');
        let saved: { work: WorkCopy; commit: string };
        try {
          saved = await save(repo, work, {
            changes,
            author,
            committer: this.ident,
            message: trailers ? `${subject}\n\n${trailers}` : subject,
            ident: this.ident,
          });
        } catch (e) {
          if (e instanceof PushRejectedError) {
            rejected = { head, text: errorText(e) };
            continue;
          }
          if (e instanceof GitError) {
            this.setState(row.id, 'no_push', errorText(e));
            throw new HttpError(502, 'no_push', errorText(e));
          }
          throw e;
        }
        forgetChanges(
          this.db,
          row.id,
          changes.map((c) => c.path),
        );
        if (this.row(row.id)?.state === 'no_push') this.setState(row.id, 'ok', null);
        clearRepoDetail(this.db, row.id, SAVE_NOTE);
        await this.recordHead(row.id, repo, saved.commit);
        this.noteWork(row.id, saved.work.commit);
        this.backups.schedule(row.id);
        return { head: saved.work.commit, saved: n, commit: saved.commit };
      }
      const text = rejected?.text ?? 'the host rejected the push at each attempt';
      setRepoDetail(this.db, row.id, `${SAVE_NOTE} at ${now()}: ${text}`);
      throw new HttpError(502, 'push_rejected', `${text}. The changes stay unsaved`);
    });
  }

  /**
   * The service does not keep the reverted versions. Open live notes follow, as
   * for all changes of the working copy.
   */
  async revert(row: RepoRow, select: (path: string) => boolean): Promise<{ head: string | null; reverted: number }> {
    return this.mutex.run(String(row.id), async () => {
      const repo = await this.openOrFail(row);
      let work = await this.work(row, repo, await repo.head());
      const changes = (await unsavedChanges(repo, work)).filter((c) => select(c.path));
      if (changes.length === 0) return { head: work.commit, reverted: 0 };
      const reverted = fileCount(changes, await this.renames(row.id, repo, work.commit!));
      work = await revert(repo, work, changes, this.ident);
      forgetChanges(
        this.db,
        row.id,
        changes.map((c) => c.path),
      );
      this.noteWork(row.id, work.commit);
      this.backups.schedule(row.id);
      return { head: work.commit, reverted };
    });
  }

  /** For each unsaved path, with the most bytes first. */
  changers(repoId: number): Map<string, UnsavedChanger[]> {
    const byPath = new Map<string, UnsavedChanger[]>();
    for (const r of changersOf(this.db, repoId)) {
      const { path, ...changer } = r;
      byPath.set(path, [...(byPath.get(path) ?? []), changer]);
    }
    return byPath;
  }

  /** With the most bytes first. */
  private changedBy(repoId: number, paths: ReadonlySet<string>) {
    const bytes = new Map<number, number>();
    for (const r of changeBytes(this.db, repoId)) {
      if (paths.has(r.path)) bytes.set(r.user_id, (bytes.get(r.user_id) ?? 0) + r.bytes);
    }
    return [...bytes]
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .map(([id]) => userById(this.db, id))
      .filter((u) => u !== undefined);
  }

  /**
   * The renames among the unsaved changes in `work`, a commit of the working
   * copy. The devices ask for the number of unsaved files frequently. Thus the
   * result for the last commit of each repo stays in memory.
   */
  async renames(repoId: number, repo: BareRepo, work: string): Promise<ReadonlyMap<string, string>> {
    const known = this.lastRenames.get(repoId);
    if (known?.work === work) return known.renames;
    const renames = await repo.renames(await repo.parentOf(work), work);
    this.lastRenames.set(repoId, { work, renames });
    return renames;
  }

  /** Without a fetch and for all states of the repo. A disconnect deletes these changes. */
  async unsavedCount(row: RepoRow): Promise<number> {
    return this.mutex.run(String(row.id), async () => {
      if (!existsSync(this.dir(row.id))) return 0;
      const repo = new BareRepo(this.dir(row.id), row.branch, { kind: 'none' });
      const commit = await repo.resolve(WORK_REF);
      if (!commit) return 0;
      const changes = await unsavedChanges(repo, { commit, base: await repo.parentOf(commit) });
      return fileCount(changes, await this.renames(row.id, repo, commit));
    });
  }

  async storeFile(row: RepoRow, file: string): Promise<string> {
    return this.mutex.run(String(row.id), async () => (await this.openOrFail(row)).writeBlobFrom(file));
  }

  /** If there is no clone, it does nothing. */
  async withClone(row: RepoRow, fn: (repo: BareRepo) => Promise<void>): Promise<void> {
    await this.mutex.run(String(row.id), async () => {
      if (existsSync(this.dir(row.id))) await fn(await this.open(row));
    });
  }

  /**
   * docs/design/sync.md, Rules for edge cases, "History rewritten (force push)"
   * and "Branch deleted on the host". The service accepts a new history, and
   * writes a note for the owners.
   */
  private async checkHistory(id: number, repo: BareRepo, head: string | null): Promise<void> {
    const known = this.row(id)?.known_head ?? null;
    if (known && !head) {
      // An empty tree looks like a deletion of all the files, and makes all the
      // devices empty. A commit then starts the branch again with only its own
      // files. To prevent this, pause and keep known_head until the branch is
      // there again.
      throw new HttpError(409, 'branch_missing', `the branch ${repo.branch} is missing on the host. Syncs are paused`);
    }
    if (!known || !head || known === head || (await repo.isAncestor(known, head))) return;
    // The owners can restore the files from it (docs/design/history.md).
    await repo.setRef(LOST_REF, known);
    // The devices delete the files that are not in the new history. Tell the
    // owners the names of the files and the commit that contains them.
    const dropped = (await repo.diff(known, head).catch(() => [])).filter((c) => c.newSha === null).map((c) => c.path);
    const detail = `history rewritten at ${now()}: ${known.slice(0, 12)} is not in the history of ${head.slice(0, 12)}${droppedText(dropped, known)}`;
    console.warn(`repo ${id}: ${detail}`);
    setRepoDetail(this.db, id, detail);
  }

  private async openOrFail(row: RepoRow): Promise<BareRepo> {
    if (row.state === 'unverified') throw new HttpError(409, 'repo_unverified', 'first, verify the repo');
    try {
      return await this.open(row);
    } catch (e) {
      this.setState(row.id, 'unreachable', errorText(e));
      throw new HttpError(502, 'unreachable', errorText(e));
    }
  }

  /**
   * The clone without the lock and without Git, only to read blobs. Git can
   * read objects while a different process writes. Null if there is no clone.
   */
  readOnly(row: RepoRow): BareRepo | null {
    const dir = this.dir(row.id);
    if (row.state === 'unverified' || !existsSync(dir)) return null;
    const repo = new BareRepo(dir, row.branch, { kind: 'none' });
    repo.lfs = this.lfsOf(row);
    return repo;
  }

  /** The last fetch or push after the start of the service. Null if there was none. */
  lastFetchAt(id: number): string | null {
    const at = this.lastFetch.get(id);
    return at === undefined ? null : new Date(at).toISOString();
  }

  /** The next read fetches, for example after a new URL or a new branch. */
  forgetFetch(id: number): void {
    this.lastFetch.delete(id);
  }

  async removeClone(id: number): Promise<void> {
    await this.mutex.run(String(id), () => rm(this.dir(id), { recursive: true, force: true }));
    this.lastFetch.delete(id);
    this.lastRenames.delete(id);
  }
}

/** The clone from before a verify, until the new clone has its working copy. */
const previousOf = (dir: string) => `${dir}.previous`;
/** A clone that is not necessary any more. Its deletion can stop before it is complete. */
const discardedOf = (dir: string) => `${dir}.discarded`;

/** While there is a previous clone, the new clone is possibly not complete. Returns true if there was one. */
async function restorePrevious(dir: string): Promise<boolean> {
  await rm(discardedOf(dir), { recursive: true, force: true });
  if (!existsSync(previousOf(dir))) return false;
  await rm(dir, { recursive: true, force: true });
  await rename(previousOf(dir), dir);
  return true;
}

/** The new name comes first. Thus an incomplete deletion never looks like a previous clone. */
async function discardPrevious(dir: string): Promise<void> {
  if (!existsSync(previousOf(dir))) return;
  await rename(previousOf(dir), discardedOf(dir));
  await rm(discardedOf(dir), { recursive: true, force: true });
}

function droppedText(paths: string[], old: string): string {
  if (paths.length === 0) return '. No files are missing';
  const named = paths.slice(0, 5).join(', ');
  const more = paths.length > 5 ? ` and ${paths.length - 5} more` : '';
  const files = paths.length === 1 ? '1 file' : `${paths.length} files`;
  return `. The new history does not contain ${files}. All devices deleted: ${named}${more}. You can find the deleted files in commit ${old.slice(0, 12)}`;
}
