import { existsSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AutosaveMode, RepoInfo, RepoState, UnsavedChanger } from '@vault-colab/shared';
import type { Config } from './config.ts';
import { type Db, now } from './db.ts';
import { HttpError } from './errors.ts';
import type { RepoAuth } from './git/auth.ts';
import { type CheckedChange, KeyedMutex, PushRetriesExhaustedError } from './git/commit.ts';
import { GitError, git } from './git/exec.ts';
import { allowedHosts, privateHostProblem, repoHost } from './git/hosts.ts';
import { BareRepo, HOST_WORK_REF, type Identity, PushRejectedError, type TreeChange, WORK_REF } from './git/repo.ts';
import { parseSshTarget, scanHostKeys } from './git/ssh.ts';
import { currentWork, followBranch, revert, save, stage, unsavedChanges, type WorkCopy } from './git/work.ts';
import { decryptSecret } from './security.ts';

export interface RepoRow {
  id: number;
  url: string;
  branch: string;
  auth_kind: 'ssh' | 'https' | 'none';
  secret_enc: Uint8Array | null;
  public_key: string | null;
  host_key: string | null;
  known_head: string | null;
  size_bytes: number | null;
  size_alert_step: number;
  state: RepoState;
  state_detail: string | null;
  autosave: AutosaveMode;
  autosave_idle_minutes: number;
  ignore: string;
}

export const PROBE_REF = 'refs/vault-colab/probe';

/** A working copy moved: a device's changes, a live note (`live`), a save, or a branch that moved. */
export interface WorkMove {
  repoId: number;
  before: string | null;
  after: string | null;
  live: boolean;
}

/**
 * Owns the bare clones (design doc: Data model, Clones). Every operation on
 * one repo runs under that repo's lock, so fetches and commits never overlap.
 */
export class RepoManager {
  private readonly mutex = new KeyedMutex();
  private readonly lastFetch = new Map<number, number>();
  private readonly db: Db;
  private readonly config: Config;

  constructor(db: Db, config: Config) {
    this.db = db;
    this.config = config;
  }

  row(id: number): RepoRow | undefined {
    return this.db.get<RepoRow>('SELECT * FROM repos WHERE id = ?', id);
  }

  info(row: RepoRow): RepoInfo {
    const owners = this.db
      .all<{ username: string }>(
        'SELECT u.username FROM repo_owners o JOIN users u ON u.id = o.user_id WHERE o.repo_id = ? ORDER BY u.username',
        row.id,
      )
      .map((o) => o.username);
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
    if (!row.secret_enc) throw new HttpError(409, 'repo_unverified', 'repo has no credential');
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
    // A lost clone: the working copy comes back from its backup on the host.
    const backup = await repo.resolve(HOST_WORK_REF);
    if (backup && !(await repo.resolve(WORK_REF))) {
      await repo.setRef(WORK_REF, backup);
      console.warn(`repo ${row.id}: working copy restored from the host's backup`);
    }
    return repo;
  }

  private setState(id: number, state: RepoState, detail: string | null): void {
    this.db.run('UPDATE repos SET state = ?, state_detail = ? WHERE id = ?', state, detail, id);
  }

  /** The branch head the service last fetched or pushed, and the clone's size. */
  private async recordHead(id: number, repo: BareRepo, head: string | null): Promise<void> {
    const size = await repo.packedSize();
    this.db.run('UPDATE repos SET known_head = ?, size_bytes = ? WHERE id = ?', head, size, id);
    this.lastFetch.set(id, Date.now());
  }

  private readonly headListeners = new Set<(repoId: number) => void>();
  /** The working copy each repo had when last seen, to tell the listeners when it moves. */
  private readonly lastWork = new Map<number, string | null>();

  /**
   * Called whenever a repo's working copy moves: a device's changes, a live
   * note, a save, or a branch moved by another Git client. The listener runs
   * while the repo's lock is held, so it must not wait for the repo itself.
   */
  onHeadChange(listener: (repoId: number) => void): void {
    this.headListeners.add(listener);
  }

  /** The working copy's commit as last seen, without the lock or Git. */
  lastWorkOf(repoId: number): string | null {
    return this.lastWork.get(repoId) ?? null;
  }

  private readonly moveListeners = new Set<(move: WorkMove) => void>();

  /**
   * Called with every move of a working copy, where it came from and went
   * to; for the events that tell devices to sync. Runs with the lock held.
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
   * The repo paths that differ between two working-copy commits, from the
   * clone as it is, without the lock: commits never change. Null when that
   * can't be told, which counts as every path.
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

  /** Vault Colab, as the author and committer of working-copy commits. */
  private get ident(): Identity {
    return { name: 'Vault Colab', email: `noreply@${this.config.publicHost}` };
  }

  /** Who changed an unsaved path most, for a conflict copy's name. */
  private changedMost(repoId: number, path: string): string {
    const row = this.db.get<{ username: string }>(
      `SELECT u.username FROM work_changes w JOIN users u ON u.id = w.user_id
       WHERE w.repo_id = ? AND w.path = ? ORDER BY w.bytes DESC, u.id LIMIT 1`,
      repoId,
      path,
    );
    return row?.username ?? 'unsaved';
  }

  /**
   * The working copy, moved onto `head` when the branch moved. Keeps it as it
   * is while the branch is missing. The caller holds the lock.
   */
  private async work(row: RepoRow, repo: BareRepo, head: string | null): Promise<WorkCopy> {
    let work = await currentWork(repo, head, this.ident);
    if (head !== null && work.base !== head) {
      work = await followBranch(repo, work, head, {
        ident: this.ident,
        label: (p) => this.changedMost(row.id, p),
        now: new Date(),
      });
      this.scheduleBackup(row.id);
    }
    this.noteWork(row.id, work.commit);
    return work;
  }

  /**
   * Pin the host key, clone afresh and prove write access with a probe ref
   * (design doc: Connecting a repo, step 4).
   */
  async verify(row: RepoRow, acceptHistory = false): Promise<RepoRow> {
    return this.mutex.run(String(row.id), async () => {
      const host = repoHost(row.url, row.auth_kind);
      const problem = host && (await privateHostProblem(host, allowedHosts(this.config.privateGitHosts)));
      if (problem) {
        this.setState(row.id, 'unverified', problem);
        throw new HttpError(400, 'private_host', problem);
      }
      if (row.auth_kind === 'ssh') {
        const target = parseSshTarget(row.url);
        if (!target) throw new HttpError(400, 'bad_request', 'not an SSH URL');
        try {
          const hostKey = await scanHostKeys(target);
          this.db.run('UPDATE repos SET host_key = ? WHERE id = ?', hostKey, row.id);
          row = { ...row, host_key: hostKey };
        } catch (e) {
          this.setState(row.id, 'unreachable', errorText(e));
          throw new HttpError(502, 'unreachable', errorText(e));
        }
      }
      // The old clone holds the working copy: it moves aside, and its working
      // copy goes into the new clone, which follows the new branch head later.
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
      // Design doc: "Repo moves to another host". The new history has to
      // contain the head the service last saw, or an owner confirms it.
      const known = row.known_head;
      if (known && head !== known) {
        if (!head) {
          // Taking an empty branch would make every device delete its files.
          const detail = 'the repo is empty, while the service last saw commits in it';
          this.setState(row.id, 'unverified', detail);
          throw new HttpError(
            409,
            'history_missing',
            `${detail}. Push the old history to it first, or connect it as a new repo.`,
          );
        }
        if (!(await repo.isAncestor(known, head))) {
          const detail = `${known.slice(0, 12)}, the last commit the service saw, is not in this repo's history`;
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
   * The working copy, with the branch fetched at most once per fetch interval
   * (design doc: Syncing against it). A host out of reach doesn't stop it:
   * the clone's own branch head serves until the next fetch succeeds. `head`
   * is the working copy's commit; `unsaved` its paths that differ from the branch.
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
          // The branch is gone from the host: work on with the working copy while there is one.
          if (!(e instanceof HttpError && e.code === 'branch_missing' && (await repo.resolve(WORK_REF)))) throw e;
          head = null;
        }
      }
      const work = await this.work(row, repo, head);
      return { repo, head: work.commit, unsaved: await unsavedChanges(repo, work) };
    });
  }

  /** Fetch, check the history, record the branch head. Throws `unreachable` or `branch_missing`. */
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
   * Apply changes to the working copy and record who made them: a user id,
   * counted in bytes of the content they sent, or for a live note the bytes
   * each person typed. Answers the working copy's commit. Throws
   * ConflictError when an expected sha no longer matches.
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
          const sent = 'content' in c && c.content ? c.content.byteLength : 1;
          const people = typeof by === 'number' ? new Map([[by, sent]]) : by;
          const paths = c.op === 'rename' ? [c.fromPath, c.path] : [c.path];
          for (const path of paths)
            for (const [userId, bytes] of people) {
              this.db.run(
                `INSERT INTO work_changes (repo_id, path, user_id, bytes, changed_at) VALUES (?, ?, ?, ?, ?)
               ON CONFLICT (repo_id, path, user_id) DO UPDATE SET bytes = bytes + excluded.bytes, changed_at = excluded.changed_at`,
                row.id,
                path,
                userId,
                Math.max(bytes, 1),
                at,
              );
            }
        }
      });
      this.noteWork(row.id, work.commit, opts.live);
      this.scheduleBackup(row.id);
      return work.commit!;
    });
  }

  /**
   * Commit the unsaved changes whose paths `select` takes to the branch, as
   * one commit (design doc: Save). `saver` is who asked; null for the nightly
   * save. The author is whoever changed the most bytes of those paths, and
   * the others who changed one are co-authors. `message`, when it has any
   * text, is the commit's message instead of the one made up here.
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
          throw new HttpError(502, 'unreachable', 'the Git host cannot be reached; the changes stay unsaved');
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
        this.db.tx(() => {
          for (const c of changes)
            this.db.run('DELETE FROM work_changes WHERE repo_id = ? AND path = ?', row.id, c.path);
        });
        if (this.row(row.id)?.state === 'no_push') this.setState(row.id, 'ok', null);
        await this.recordHead(row.id, repo, saved.commit);
        this.noteWork(row.id, saved.work.commit);
        this.scheduleBackup(row.id);
        return { head: saved.work.commit, saved: n, commit: saved.commit };
      }
      throw new PushRetriesExhaustedError();
    });
  }

  /**
   * Put the unsaved paths `select` takes back as they are on the branch, for
   * every device, and forget who changed them. Nothing keeps the reverted
   * versions. Open live notes follow, as for any change to the working copy.
   */
  async revert(row: RepoRow, select: (path: string) => boolean): Promise<{ head: string | null; reverted: number }> {
    return this.mutex.run(String(row.id), async () => {
      const repo = await this.openOrFail(row);
      let work = await this.work(row, repo, await repo.head());
      const changes = (await unsavedChanges(repo, work)).filter((c) => select(c.path));
      if (changes.length === 0) return { head: work.commit, reverted: 0 };
      work = await revert(repo, work, changes, this.ident);
      this.db.tx(() => {
        for (const c of changes) this.db.run('DELETE FROM work_changes WHERE repo_id = ? AND path = ?', row.id, c.path);
      });
      this.noteWork(row.id, work.commit);
      this.scheduleBackup(row.id);
      return { head: work.commit, reverted: changes.length };
    });
  }

  /** Who changed each unsaved path of a repo since it was last saved, most bytes first. */
  changers(repoId: number): Map<string, UnsavedChanger[]> {
    const byPath = new Map<string, UnsavedChanger[]>();
    for (const r of this.db.all<UnsavedChanger & { path: string }>(
      `SELECT w.path, u.username, u.author_name, w.bytes, w.changed_at FROM work_changes w
       JOIN users u ON u.id = w.user_id WHERE w.repo_id = ? ORDER BY w.bytes DESC, u.username`,
      repoId,
    )) {
      const { path, ...changer } = r;
      byPath.set(path, [...(byPath.get(path) ?? []), changer]);
    }
    return byPath;
  }

  /** The users who changed these paths since their last save, most bytes first. */
  private changedBy(repoId: number, paths: ReadonlySet<string>) {
    const bytes = new Map<number, number>();
    for (const r of this.db.all<{ path: string; user_id: number; bytes: number }>(
      'SELECT path, user_id, bytes FROM work_changes WHERE repo_id = ?',
      repoId,
    )) {
      if (paths.has(r.path)) bytes.set(r.user_id, (bytes.get(r.user_id) ?? 0) + r.bytes);
    }
    return [...bytes]
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .map(([id]) =>
        this.db.get<{ username: string; author_name: string; author_email: string }>(
          'SELECT username, author_name, author_email FROM users WHERE id = ?',
          id,
        ),
      )
      .filter((u) => u !== undefined);
  }

  /**
   * Unsaved files in the clone's working copy as it is, with no fetch and
   * whatever the repo's state: what a disconnect would throw away.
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

  /** At startup: back up every working copy that changed after its last backup. */
  async backupAll(): Promise<void> {
    for (const { id } of this.db.all<{ id: number }>('SELECT id FROM repos')) {
      await this.backup(id).catch((e: unknown) => console.error(`repo ${id}: backup failed:`, e));
    }
  }

  /** The night whose save already ran, as a date string; failed idle saves, by repo, to wait before the next try. */
  private nightSavedOn = '';
  private readonly idleFailedAt = new Map<number, number>();

  /**
   * Repos whose unsaved changes are due to be saved by themselves now
   * (design doc: Saved automatically): at `nightHour` once a night for those
   * set to `night`, and for those set to `idle` once nobody changed anything
   * for their time. The caller saves them, and reports a failed idle save
   * with `autosaveFailed`, which waits 15 minutes before the next try.
   */
  async dueAutosaves(now: Date, nightHour: number | null): Promise<number[]> {
    const due: number[] = [];
    const today = now.toDateString();
    if (nightHour !== null && now.getHours() === nightHour && this.nightSavedOn !== today) {
      this.nightSavedOn = today;
      const night = this.db.all<{ id: number }>(
        "SELECT id FROM repos WHERE autosave = 'night' AND state != 'unverified' ORDER BY id",
      );
      due.push(...(await this.withUnsaved(night.map((r) => r.id))));
    }
    const idle = this.db.all<{ id: number; minutes: number; last: string }>(
      `SELECT r.id, r.autosave_idle_minutes AS minutes, MAX(w.changed_at) AS last
       FROM repos r JOIN work_changes w ON w.repo_id = r.id
       WHERE r.autosave = 'idle' AND r.state != 'unverified' GROUP BY r.id ORDER BY r.id`,
    );
    const quiet = idle
      .filter((r) => Date.parse(r.last) <= now.getTime() - r.minutes * 60_000)
      .filter((r) => (this.idleFailedAt.get(r.id) ?? 0) <= now.getTime() - 15 * 60_000)
      .map((r) => r.id);
    for (const id of await this.withUnsaved(quiet)) if (!due.includes(id)) due.push(id);
    return due;
  }

  autosaveFailed(id: number, now: Date): void {
    this.idleFailedAt.set(id, now.getTime());
  }

  /** Repo ids whose working copy has unsaved changes, for the nightly save. */
  async withUnsaved(
    among: readonly number[] = this.db
      .all<{ id: number }>("SELECT id FROM repos WHERE state != 'unverified'")
      .map((r) => r.id),
  ): Promise<number[]> {
    const ids: number[] = [];
    for (const id of among) {
      const row = this.row(id)!;
      try {
        if ((await this.fresh(row)).unsaved.length > 0) ids.push(id);
      } catch {
        // Out of reach or paused: the next night tries again.
      }
    }
    return ids;
  }

  // --- the working copy's backup on the host (design doc: Off the service's disk)

  private readonly backupTimers = new Map<number, NodeJS.Timeout>();

  private scheduleBackup(id: number): void {
    if (this.config.workBackupMs <= 0 || this.backupTimers.has(id)) return;
    const timer = setTimeout(() => void this.backup(id), this.config.workBackupMs);
    timer.unref();
    this.backupTimers.set(id, timer);
  }

  /** Push the working copy to the host when it differs from the host's copy. */
  async backup(id: number): Promise<void> {
    const timer = this.backupTimers.get(id);
    if (timer) clearTimeout(timer);
    this.backupTimers.delete(id);
    const row = this.row(id);
    if (!row || row.state === 'unverified') return;
    await this.mutex.run(String(id), async () => {
      if (!existsSync(this.dir(id))) return;
      const repo = await this.open(row);
      const work = await repo.resolve(WORK_REF);
      if (!work || work === (await repo.resolve(HOST_WORK_REF))) return;
      try {
        await repo.pushWork(work);
      } catch (e) {
        const detail = `the backup of unsaved changes on the host failed at ${now()}: ${errorText(e)}`;
        console.warn(`repo ${id}: ${detail}`);
        this.db.run('UPDATE repos SET state_detail = ? WHERE id = ?', detail, id);
        this.scheduleBackup(id);
      }
    });
  }

  /** For shutdown: every backup that is due, at once. */
  async flushBackups(): Promise<void> {
    await Promise.allSettled([...this.backupTimers.keys()].map((id) => this.backup(id)));
  }

  /**
   * Design doc: "History rewritten (force push)" and "Branch deleted on the host". When the head we last saw
   * is not in the fetched history, log it and keep a note for the owners; the
   * new head is taken as it is, and plugins see the difference as remote changes.
   */
  private async checkHistory(id: number, repo: BareRepo, head: string | null): Promise<void> {
    const known = this.row(id)?.known_head ?? null;
    if (known && !head) {
      // An empty tree would read as "every file was deleted" and empty every
      // device, and a commit would start the branch over with only its own
      // files. Pause instead, keeping known_head, until the branch is back.
      throw new HttpError(409, 'branch_missing', `the branch ${repo.branch} is missing on the host; syncs are paused`);
    }
    if (!known || !head || known === head || (await repo.isAncestor(known, head))) return;
    // Devices delete what the new history dropped: name it, and where it is.
    const dropped = (await repo.diff(known, head).catch(() => [])).filter((c) => c.newSha === null).map((c) => c.path);
    const detail = `history rewritten at ${now()}: ${known.slice(0, 12)} is not in the history of ${head.slice(0, 12)}${droppedText(dropped, known)}`;
    console.warn(`repo ${id}: ${detail}`);
    this.db.run('UPDATE repos SET state_detail = ? WHERE id = ?', detail, id);
  }

  private async openOrFail(row: RepoRow): Promise<BareRepo> {
    if (row.state === 'unverified') throw new HttpError(409, 'repo_unverified', 'verify the repo first');
    try {
      return await this.open(row);
    } catch (e) {
      this.setState(row.id, 'unreachable', errorText(e));
      throw new HttpError(502, 'unreachable', errorText(e));
    }
  }

  /** The next read fetches, as after a new URL or branch. */
  /** When the service last fetched from or pushed to the repo's host, since it started; null before. */
  lastFetchAt(id: number): string | null {
    const at = this.lastFetch.get(id);
    return at === undefined ? null : new Date(at).toISOString();
  }

  /** When the repo's last automatic save after a quiet time failed, if it did since the service started. */
  autosaveFailedAt(id: number): string | null {
    const at = this.idleFailedAt.get(id);
    return at === undefined ? null : new Date(at).toISOString();
  }

  forgetFetch(id: number): void {
    this.lastFetch.delete(id);
  }

  async removeClone(id: number): Promise<void> {
    await this.mutex.run(String(id), () => rm(this.dir(id), { recursive: true, force: true }));
    this.lastFetch.delete(id);
  }
}

function errorText(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return text.length > 500 ? `${text.slice(0, 500)}…` : text;
}

/** The files a rewritten history dropped, for the owners' note: the first few by name. */
function droppedText(paths: string[], old: string): string {
  if (paths.length === 0) return '; it dropped no files';
  const named = paths.slice(0, 5).join(', ');
  const more = paths.length > 5 ? ` and ${paths.length - 5} more` : '';
  const files = paths.length === 1 ? '1 file' : `${paths.length} files`;
  return `; it dropped ${files}, now deleted on every device: ${named}${more}. They are in ${old.slice(0, 12)}`;
}
