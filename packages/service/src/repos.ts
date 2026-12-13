import { existsSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { RepoInfo, RepoState, UnsavedChanger } from '@vault-colab/shared';
import type { Config } from './config.ts';
import { type Db, now } from './db.ts';
import { errorText, HttpError } from './errors.ts';
import type { RepoAuth } from './git/auth.ts';
import { type CheckedChange, KeyedMutex, PushRetriesExhaustedError } from './git/commit.ts';
import { GitError, git } from './git/exec.ts';
import { allowedHosts, privateHostProblem, repoHost, repoUrlProblem } from './git/hosts.ts';
import {
  BareRepo,
  contentSize,
  HOST_WORK_REF,
  type Identity,
  PushRejectedError,
  type TreeChange,
  WORK_REF,
} from './git/repo.ts';
import { parseSshTarget, scanHostKeys } from './git/ssh.ts';
import { currentWork, followBranch, revert, save, stage, unsavedChanges, type WorkCopy } from './git/work.ts';
import { decryptSecret } from './security.ts';
import { ownerNames } from './store/owners.ts';
import { repoById, setHostKey, setKnownHead, setRepoDetail, setRepoState } from './store/repos.ts';
import type { RepoRow } from './store/rows.ts';
import { userById } from './store/users.ts';
import { changeBytes, changedMost, changersOf, forgetChanges, recordChange } from './store/work-changes.ts';
import { WorkBackups } from './work-backups.ts';

export const PROBE_REF = 'refs/vault-colab/probe';

/** A change of a working copy: changes from a device, a live note (`live`), a save, or a change of the branch. */
export interface WorkMove {
  repoId: number;
  before: string | null;
  after: string | null;
  live: boolean;
}

/**
 * Owns the bare clones (design doc: Data model, Clones). Each operation on a
 * repo runs with the lock of that repo. Thus fetches and commits never overlap.
 */
export class RepoManager {
  private readonly mutex = new KeyedMutex();
  private readonly lastFetch = new Map<number, number>();
  private readonly db: Db;
  private readonly config: Config;
  /** The backups of the working copies on their hosts. */
  readonly backups: WorkBackups;

  constructor(db: Db, config: Config) {
    this.db = db;
    this.config = config;
    this.backups = new WorkBackups(db, config.workBackupMs, this);
  }

  row(id: number): RepoRow | undefined {
    return repoById(this.db, id);
  }

  info(row: RepoRow): RepoInfo {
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

  private async open(row: RepoRow): Promise<BareRepo> {
    const dir = this.dir(row.id);
    if (existsSync(dir)) return new BareRepo(dir, row.branch, this.auth(row));
    await mkdir(this.config.clonesDir, { recursive: true });
    const repo = await BareRepo.clone(row.url, dir, row.branch, this.auth(row));
    // The clone was lost. The working copy comes back from its backup on the host.
    const backup = await repo.resolve(HOST_WORK_REF);
    if (backup && !(await repo.resolve(WORK_REF))) {
      await repo.setRef(WORK_REF, backup);
      console.warn(`repo ${row.id}: the working copy is restored from the backup on the host`);
    }
    return repo;
  }

  private setState(id: number, state: RepoState, detail: string | null): void {
    setRepoState(this.db, id, state, detail);
  }

  /** The head of the branch at the last fetch or push of the service, and the size of the clone. */
  private async recordHead(id: number, repo: BareRepo, head: string | null): Promise<void> {
    const size = await repo.packedSize();
    setKnownHead(this.db, id, head, size);
    this.lastFetch.set(id, Date.now());
  }

  private readonly headListeners = new Set<(repoId: number) => void>();
  /** The last known working copy of each repo, to tell the listeners about a change. */
  private readonly lastWork = new Map<number, string | null>();

  /**
   * Calls `listener` each time that the working copy of a repo changes: changes
   * from a device, a live note, a save, or a change of the branch by a
   * different Git client. The listener runs with the lock of the repo. Thus it
   * must not wait for the repo.
   */
  onHeadChange(listener: (repoId: number) => void): void {
    this.headListeners.add(listener);
  }

  /** The last known commit of the working copy, without the lock and without Git. */
  lastWorkOf(repoId: number): string | null {
    return this.lastWork.get(repoId) ?? null;
  }

  private readonly moveListeners = new Set<(move: WorkMove) => void>();

  /**
   * Calls `listener` for each change of a working copy, with the commits before
   * and after it. The events that tell devices to sync use this. It runs with
   * the lock.
   */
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
   * The repo paths that are different between two commits of the working copy.
   * It reads the current clone without the lock, because commits never change.
   * Null when there is no answer. The caller then uses all the paths.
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

  /** Vault Colab as the author and the committer of the commits in the working copy. */
  private get ident(): Identity {
    return { name: 'Vault Colab', email: `noreply@${this.config.publicHost}` };
  }

  /** The user who changed an unsaved path the most, for the name of a conflict copy. */
  private changedMost(repoId: number, path: string): string {
    return changedMost(this.db, repoId, path) ?? 'unsaved';
  }

  /**
   * The working copy, applied to `head` when the branch changed. If the branch
   * is missing, the working copy does not change. The caller has the lock.
   */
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

  /**
   * Records the host key, makes a new clone, and makes sure that there is write
   * access with a probe ref (design doc: Connecting a repo, step 4).
   */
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
      // The old clone contains the working copy. The old clone moves to a
      // different path, and its working copy goes into the new clone. Later,
      // the working copy follows the head of the new branch.
      const dir = this.dir(row.id);
      const previous = `${dir}.previous`;
      await rm(previous, { recursive: true, force: true });
      if (existsSync(dir)) await rename(dir, previous);
      let repo: BareRepo;
      try {
        repo = await this.open(row);
        if (existsSync(previous)) {
          const old = new BareRepo(previous, row.branch, { kind: 'none' });
          if (await old.resolve(WORK_REF)) {
            await git(['fetch', '--quiet', '--no-tags', previous, `+${WORK_REF}:${WORK_REF}`], { cwd: dir });
          }
        }
      } catch (e) {
        await rm(dir, { recursive: true, force: true });
        if (existsSync(previous)) await rename(previous, dir);
        this.setState(row.id, 'unreachable', errorText(e));
        throw new HttpError(502, 'unreachable', errorText(e));
      }
      await rm(previous, { recursive: true, force: true });
      try {
        await repo.probePush(PROBE_REF);
      } catch (e) {
        this.setState(row.id, 'no_push', errorText(e));
        throw new HttpError(502, 'no_push', errorText(e));
      }
      const head = await repo.head();
      let note: string | null = null;
      // Design doc: "Repo moves to another host". The new history must contain
      // the last head that the service saw. If it does not, an owner must
      // confirm it.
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
   * The working copy, after a fetch of the branch, with a maximum of one fetch
   * in each fetch interval (design doc: Syncing against it). If there is no
   * connection to the host, the service uses the branch head of the clone until
   * the next successful fetch. `head` is the commit of the working copy.
   * `unsaved` contains its paths that are different from the branch.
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
          // The branch is not on the host. Continue with the working copy while there is one.
          if (!(e instanceof HttpError && e.code === 'branch_missing' && (await repo.resolve(WORK_REF)))) throw e;
          head = null;
        }
      }
      const work = await this.work(row, repo, head);
      return { repo, head: work.commit, unsaved: await unsavedChanges(repo, work) };
    });
  }

  /** Fetches, examines the history and records the branch head. Throws `unreachable` or `branch_missing`. */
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
   * Applies changes to the working copy and records who made them. This is a
   * user id with the number of bytes that they sent. For a live note, it is the
   * number of bytes that each person typed. Returns the commit of the working
   * copy. Throws ConflictError when an expected sha is not correct.
   */
  async stage(
    row: RepoRow,
    changes: readonly CheckedChange[],
    by: number | ReadonlyMap<number, number>,
    opts: { live?: boolean } = {},
  ): Promise<string> {
    return this.mutex.run(String(row.id), async () => {
      const repo = await this.openOrFail(row);
      const work = await stage(repo, await this.work(row, repo, await repo.head()), changes, this.ident);
      const at = now();
      this.db.tx(() => {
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
    });
  }

  /**
   * Commits the unsaved changes of the paths that `select` accepts to the
   * branch, as one commit (design doc: Save). `saver` is the user who asked, or
   * null for an automatic save. The author is the user who changed the most
   * bytes of these paths. The other users who changed one of them are
   * co-authors. If `message` contains text, it replaces the default message of
   * the commit.
   */
  async save(
    row: RepoRow,
    select: (path: string) => boolean,
    saver: { username: string; author_name: string; author_email: string } | null,
    message?: string,
  ): Promise<{ head: string | null; saved: number; commit: string | null }> {
    return this.mutex.run(String(row.id), async () => {
      const repo = await this.openOrFail(row);
      for (let attempt = 1; attempt <= 4; attempt++) {
        const head = await this.fetch(row, repo);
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
        const n = changes.length;
        const files = `${n} ${n === 1 ? 'file' : 'files'}`;
        const own = message?.replace(/\r\n?/g, '\n').trim();
        const subject = own
          ? own
          : head === null
            ? 'Initial import'
            : saver
              ? `${saver.username}: saved ${files} via Vault Colab`
              : `${main?.username ?? 'Vault Colab'}: ${files} saved automatically via Vault Colab`;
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
          if (e instanceof PushRejectedError) continue;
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
        await this.recordHead(row.id, repo, saved.commit);
        this.noteWork(row.id, saved.work.commit);
        this.backups.schedule(row.id);
        return { head: saved.work.commit, saved: n, commit: saved.commit };
      }
      throw new PushRetriesExhaustedError();
    });
  }

  /**
   * Reverts the unsaved paths that `select` accepts to the version on the
   * branch, for all devices, and deletes the record of who changed them. The
   * service does not keep the reverted versions. Open live notes follow, as for
   * all other changes of the working copy.
   */
  async revert(row: RepoRow, select: (path: string) => boolean): Promise<{ head: string | null; reverted: number }> {
    return this.mutex.run(String(row.id), async () => {
      const repo = await this.openOrFail(row);
      let work = await this.work(row, repo, await repo.head());
      const changes = (await unsavedChanges(repo, work)).filter((c) => select(c.path));
      if (changes.length === 0) return { head: work.commit, reverted: 0 };
      work = await revert(repo, work, changes, this.ident);
      forgetChanges(
        this.db,
        row.id,
        changes.map((c) => c.path),
      );
      this.noteWork(row.id, work.commit);
      this.backups.schedule(row.id);
      return { head: work.commit, reverted: changes.length };
    });
  }

  /** The users who changed each unsaved path of a repo after its last save, with the most bytes first. */
  changers(repoId: number): Map<string, UnsavedChanger[]> {
    const byPath = new Map<string, UnsavedChanger[]>();
    for (const r of changersOf(this.db, repoId)) {
      const { path, ...changer } = r;
      byPath.set(path, [...(byPath.get(path) ?? []), changer]);
    }
    return byPath;
  }

  /** The users who changed these paths after their last save, with the most bytes first. */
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
   * The number of unsaved files in the current working copy of the clone,
   * without a fetch and for all states of the repo. A disconnect deletes these
   * changes.
   */
  async unsavedCount(row: RepoRow): Promise<number> {
    return this.mutex.run(String(row.id), async () => {
      if (!existsSync(this.dir(row.id))) return 0;
      const repo = new BareRepo(this.dir(row.id), row.branch, { kind: 'none' });
      const commit = await repo.resolve(WORK_REF);
      if (!commit) return 0;
      return (await unsavedChanges(repo, { commit, base: await repo.parentOf(commit) })).length;
    });
  }

  /**
   * Stores a file from the disk as a blob in the clone of a repo, with the lock
   * of the repo. Returns its sha (uploads.ts).
   */
  async storeFile(row: RepoRow, file: string): Promise<string> {
    return this.mutex.run(String(row.id), async () => (await this.openOrFail(row)).writeBlobFrom(file));
  }

  /** Runs `fn` on the clone of a repo, with the lock of the repo. If there is no clone, it does nothing. */
  async withClone(row: RepoRow, fn: (repo: BareRepo) => Promise<void>): Promise<void> {
    await this.mutex.run(String(row.id), async () => {
      if (existsSync(this.dir(row.id))) await fn(await this.open(row));
    });
  }

  /**
   * Design doc: "History rewritten (force push)" and "Branch deleted on the
   * host". If the last known head is not in the fetched history, log this and
   * write a note for the owners. The service accepts the new head, and the
   * plugins use the difference as remote changes.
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
   * The time of the last fetch from the host of the repo, or push to it, after
   * the start of the service. Null if there was none.
   */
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
  }
}

/**
 * The files that are missing after a history was rewritten, for the note to the
 * owners, with the names of the first files.
 */
function droppedText(paths: string[], old: string): string {
  if (paths.length === 0) return '. No files are missing';
  const named = paths.slice(0, 5).join(', ');
  const more = paths.length > 5 ? ` and ${paths.length - 5} more` : '';
  const files = paths.length === 1 ? '1 file' : `${paths.length} files`;
  return `. The new history does not contain ${files}. All devices deleted: ${named}${more}. You can find the deleted files in commit ${old.slice(0, 12)}`;
}
