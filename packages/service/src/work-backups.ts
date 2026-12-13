import { type Db, now } from './db.ts';
import { errorText } from './errors.ts';
import { type BareRepo, HOST_WORK_REF, WORK_REF } from './git/repo.ts';
import { allRepos, setRepoDetail } from './store/repos.ts';
import type { RepoRow } from './store/rows.ts';

// The backup of the working copy on the host (design doc: Off the service's
// disk). The service pushes it as refs/vault-colab/work some time after a
// change. At its start, the service also pushes each working copy that changed
// after its last backup. It does the same when it stops. Thus unsaved changes
// are not lost if a clone is lost.

/** How a backup gets access to the clone of a repo: with the lock of the repo, and only if there is a clone. */
export interface Clones {
  row(id: number): RepoRow | undefined;
  withClone(row: RepoRow, fn: (repo: BareRepo) => Promise<void>): Promise<void>;
}

export class WorkBackups {
  private readonly db: Db;
  /** The delay between a change of a working copy and the push of its backup. 0 or less stops the timer. */
  private readonly delayMs: number;
  private readonly clones: Clones;
  private readonly timers = new Map<number, NodeJS.Timeout>();

  constructor(db: Db, delayMs: number, clones: Clones) {
    this.db = db;
    this.delayMs = delayMs;
    this.clones = clones;
  }

  /** A working copy changed. Make a backup after the delay, if no backup is due already. */
  schedule(id: number): void {
    if (this.delayMs <= 0 || this.timers.has(id)) return;
    const timer = setTimeout(() => {
      this.run(id).catch((e: unknown) => console.error(`repo ${id}: backup error:`, e));
    }, this.delayMs);
    timer.unref();
    this.timers.set(id, timer);
  }

  /**
   * Pushes the working copy to the host if it is different from the copy there.
   * After an error, writes a note for the owners, and tries again after the
   * delay.
   */
  async run(id: number): Promise<void> {
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer);
    this.timers.delete(id);
    const row = this.clones.row(id);
    if (!row || row.state === 'unverified') return;
    await this.clones.withClone(row, async (repo) => {
      const work = await repo.resolve(WORK_REF);
      if (!work || work === (await repo.resolve(HOST_WORK_REF))) return;
      try {
        await repo.pushWork(work);
      } catch (e) {
        const detail = `the backup of unsaved changes to the host was not successful at ${now()}: ${errorText(e)}`;
        console.warn(`repo ${id}: ${detail}`);
        setRepoDetail(this.db, id, detail);
        this.schedule(id);
      }
    });
  }

  /** At the start: back up all the working copies that changed after their last backup. */
  async all(): Promise<void> {
    for (const { id } of allRepos(this.db)) {
      await this.run(id).catch((e: unknown) => console.error(`repo ${id}: backup error:`, e));
    }
  }

  /** For the shutdown: make all the backups that are due, immediately. */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.timers.keys()].map((id) => this.run(id)));
  }
}
