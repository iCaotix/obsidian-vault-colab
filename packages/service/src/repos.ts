import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { RepoInfo, RepoState } from '@vault-colab/shared';
import type { Config } from './config.ts';
import { type Db, now } from './db.ts';
import { HttpError } from './errors.ts';
import type { RepoAuth } from './git/auth.ts';
import { type CommitChangesOptions, commitChanges, KeyedMutex } from './git/commit.ts';
import { GitError } from './git/exec.ts';
import { BareRepo } from './git/repo.ts';
import { parseSshTarget, scanHostKeys } from './git/ssh.ts';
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
}

export const PROBE_REF = 'refs/vault-colab/probe';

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
    return BareRepo.clone(row.url, dir, row.branch, this.auth(row));
  }

  private setState(id: number, state: RepoState, detail: string | null): void {
    this.db.run('UPDATE repos SET state = ?, state_detail = ? WHERE id = ?', state, detail, id);
  }

  private async recordHead(id: number, repo: BareRepo, head: string | null): Promise<void> {
    const before = this.row(id)?.known_head ?? null;
    const size = await repo.packedSize();
    this.db.run('UPDATE repos SET known_head = ?, size_bytes = ? WHERE id = ?', head, size, id);
    this.lastFetch.set(id, Date.now());
    if (head !== before) for (const listener of this.headListeners) listener(id);
  }

  private readonly headListeners = new Set<(repoId: number) => void>();

  /**
   * Called whenever a fetch or a commit moves a repo's head. The listener runs
   * while the repo's lock is held, so it must not wait for the repo itself.
   */
  onHeadChange(listener: (repoId: number) => void): void {
    this.headListeners.add(listener);
  }

  /**
   * Pin the host key, clone afresh and prove write access with a probe ref
   * (design doc: Connecting a repo, step 4).
   */
  async verify(row: RepoRow, acceptHistory = false): Promise<RepoRow> {
    return this.mutex.run(String(row.id), async () => {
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
      await rm(this.dir(row.id), { recursive: true, force: true });
      let repo: BareRepo;
      try {
        repo = await this.open(row);
      } catch (e) {
        this.setState(row.id, 'unreachable', errorText(e));
        throw new HttpError(502, 'unreachable', errorText(e));
      }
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

  /** Head of the branch, fetching at most once per fetch interval. */
  async fresh(row: RepoRow): Promise<{ repo: BareRepo; head: string | null }> {
    return this.mutex.run(String(row.id), async () => {
      const repo = await this.openOrFail(row);
      const last = this.lastFetch.get(row.id) ?? 0;
      if (Date.now() - last < this.config.fetchIntervalMs) return { repo, head: await repo.head() };
      try {
        const head = await repo.fetch();
        await this.checkHistory(row.id, repo, head);
        await this.recordHead(row.id, repo, head);
        if (row.state === 'unreachable') this.setState(row.id, 'ok', null);
        return { repo, head };
      } catch (e) {
        if (e instanceof GitError) {
          this.setState(row.id, 'unreachable', errorText(e));
          throw new HttpError(502, 'unreachable', errorText(e));
        }
        throw e;
      }
    });
  }

  /** Commit under the repo's lock and record the new head. */
  async commit(row: RepoRow, opts: CommitChangesOptions): Promise<string> {
    return this.mutex.run(String(row.id), async () => {
      const repo = await this.openOrFail(row);
      try {
        const head = await commitChanges(repo, {
          ...opts,
          afterFetch: (fetched) => this.checkHistory(row.id, repo, fetched),
        });
        await this.recordHead(row.id, repo, head);
        return head;
      } catch (e) {
        if (e instanceof GitError && /push/.test(e.args[0] ?? '')) {
          this.setState(row.id, 'no_push', errorText(e));
          throw new HttpError(502, 'no_push', errorText(e));
        }
        throw e;
      }
    });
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
    const detail = `history rewritten at ${now()}: ${known.slice(0, 12)} is not in the history of ${head.slice(0, 12)}`;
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

  async removeClone(id: number): Promise<void> {
    await this.mutex.run(String(id), () => rm(this.dir(id), { recursive: true, force: true }));
    this.lastFetch.delete(id);
  }
}

function errorText(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return text.length > 500 ? `${text.slice(0, 500)}…` : text;
}
