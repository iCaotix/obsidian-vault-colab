import type { Db } from './db.ts';
import type { RepoManager } from './repos.ts';
import { idleRepos, nightlyRepoIds, verifiedRepoIds } from './store/repos.ts';

// Saved automatically (design doc: Saved automatically): a repo's unsaved
// changes are saved once a night, in the hour config.autosaveHour, service
// time; or once nobody changed anything for the repo's time; or never, as
// each repo's owners set it. main.ts runs a round every minute.

/** How long a repo waits after a failed save after a quiet time before the next try. */
const RETRY_MS = 15 * 60_000;

export class Autosave {
  private readonly db: Db;
  private readonly repos: RepoManager;
  /** The night whose save already ran, as a date string. */
  private nightSavedOn = '';
  /** When each repo's last save after a quiet time failed, since the service started. */
  private readonly failedAt = new Map<number, number>();

  constructor(db: Db, repos: RepoManager) {
    this.db = db;
    this.repos = repos;
  }

  /** One round: every repo that is due is saved, as Vault Colab, and a failure waits its turn. */
  async run(now: Date, nightHour: number | null): Promise<void> {
    for (const id of await this.due(now, nightHour)) {
      const row = this.repos.row(id);
      if (!row) continue;
      await this.repos
        .save(row, () => true, null)
        .then((r) => console.log(`repo ${id}: saved ${r.saved} files automatically`))
        .catch((e: unknown) => {
          this.failed(id, now);
          console.error(`repo ${id}: automatic save failed:`, e);
        });
    }
  }

  /**
   * Repos whose unsaved changes are due to be saved now: at `nightHour` once
   * a night for those set to `night`, and for those set to `idle` once nobody
   * changed anything for their time, but not within RETRY_MS of a failed try.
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

  /** A save after a quiet time failed: the repo waits RETRY_MS. */
  failed(id: number, now: Date): void {
    this.failedAt.set(id, now.getTime());
  }

  /** When the repo's last save after a quiet time failed, if it did since the service started. */
  failedAtOf(id: number): string | null {
    const at = this.failedAt.get(id);
    return at === undefined ? null : new Date(at).toISOString();
  }

  /** Repo ids whose working copy has unsaved changes, among these, or among every verified repo. */
  async withUnsaved(among: readonly number[] = verifiedRepoIds(this.db)): Promise<number[]> {
    const ids: number[] = [];
    for (const id of among) {
      const row = this.repos.row(id)!;
      try {
        if ((await this.repos.fresh(row)).unsaved.length > 0) ids.push(id);
      } catch {
        // Out of reach or paused: the next round tries again.
      }
    }
    return ids;
  }
}
