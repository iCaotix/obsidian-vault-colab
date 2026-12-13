import type { Db } from './db.ts';
import type { RepoManager } from './repos.ts';
import { idleRepos, nightlyRepoIds, verifiedRepoIds } from './store/repos.ts';

// Automatic saves (design doc: Saved automatically). The owners of each repo
// select when the service saves its unsaved changes:
//
// - one time each night, in the hour config.autosaveHour, in the time zone of
//   the service
// - after the repo had no changes for the time that the owners set
// - never
//
// main.ts runs this code each minute.

/** The delay before the next attempt, after an idle save was not successful. */
const RETRY_MS = 15 * 60_000;

export class Autosave {
  private readonly db: Db;
  private readonly repos: RepoManager;
  /** The night that had its save, as a date string. */
  private nightSavedOn = '';
  /** For each repo: the time of the last idle save that was not successful, after the start of the service. */
  private readonly failedAt = new Map<number, number>();

  constructor(db: Db, repos: RepoManager) {
    this.db = db;
    this.repos = repos;
  }

  /** One round: it saves each repo that is due, as Vault Colab. A repo with an error waits for its next time. */
  async run(now: Date, nightHour: number | null): Promise<void> {
    for (const id of await this.due(now, nightHour)) {
      const row = this.repos.row(id);
      if (!row) continue;
      await this.repos
        .save(row, () => true, null)
        .then((r) => console.log(`repo ${id}: saved ${r.saved} files automatically`))
        .catch((e: unknown) => {
          this.failed(id, now);
          console.error(`repo ${id}: the automatic save was not successful:`, e);
        });
    }
  }

  /**
   * The repos with unsaved changes that are due now. Repos with the value
   * `night` are due at `nightHour`, one time each night. Repos with the value
   * `idle` are due after their time without changes, but not less than RETRY_MS
   * after an attempt that was not successful.
   */
  async due(now: Date, nightHour: number | null): Promise<number[]> {
    const due: number[] = [];
    const today = now.toDateString();
    if (nightHour !== null && now.getHours() === nightHour && this.nightSavedOn !== today) {
      this.nightSavedOn = today;
      due.push(...(await this.withUnsaved(nightlyRepoIds(this.db))));
    }
    const quiet = idleRepos(this.db)
      .filter((r) => Date.parse(r.last) <= now.getTime() - r.minutes * 60_000)
      .filter((r) => (this.failedAt.get(r.id) ?? 0) <= now.getTime() - RETRY_MS)
      .map((r) => r.id);
    for (const id of await this.withUnsaved(quiet)) if (!due.includes(id)) due.push(id);
    return due;
  }

  /** An idle save was not successful. The repo waits for RETRY_MS. */
  failed(id: number, now: Date): void {
    this.failedAt.set(id, now.getTime());
  }

  /**
   * The time of the last idle save of the repo that was not successful, after
   * the start of the service. Null if there was none.
   */
  failedAtOf(id: number): string | null {
    const at = this.failedAt.get(id);
    return at === undefined ? null : new Date(at).toISOString();
  }

  /**
   * The ids of the repos that have unsaved changes in their working copy, from
   * this list or from all the verified repos.
   */
  async withUnsaved(among: readonly number[] = verifiedRepoIds(this.db)): Promise<number[]> {
    const ids: number[] = [];
    for (const id of among) {
      const row = this.repos.row(id)!;
      try {
        if ((await this.repos.fresh(row)).unsaved.length > 0) ids.push(id);
      } catch {
        // There is no connection, or the repo is paused. The next round tries again.
      }
    }
    return ids;
  }
}
