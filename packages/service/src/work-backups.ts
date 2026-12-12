import { type Db, now } from './db.ts';
import { errorText } from './errors.ts';
import { type BareRepo, HOST_WORK_REF, WORK_REF } from './git/repo.ts';
import { allRepos, setRepoDetail } from './store/repos.ts';
import type { RepoRow } from './store/rows.ts';

// The working copy's backup on the host (design doc: Off the service's
// disk): pushed as refs/vault-colab/work a while after it moved, at startup
// for every working copy that moved after its last backup, and at shutdown,
// so that unsaved changes outlive a lost clone.

/** How a backup gets at a repo's clone: under the repo's lock, and only when there is one. */
export interface Clones {
  row(id: number): RepoRow | undefined;
  withClone(row: RepoRow, fn: (repo: BareRepo) => Promise<void>): Promise<void>;
}

export class WorkBackups {
  private readonly db: Db;
  /** How long after a working copy moved its backup is pushed; 0 or less turns the timer off. */
  private readonly delayMs: number;
  private readonly clones: Clones;
  private readonly timers = new Map<number, NodeJS.Timeout>();

  constructor(db: Db, delayMs: number, clones: Clones) {
    this.db = db;
    this.delayMs = delayMs;
    this.clones = clones;
  }

  /** A working copy moved: back it up after the delay, unless a backup is due already. */
  schedule(id: number): void {
    if (this.delayMs <= 0 || this.timers.has(id)) return;
    const timer = setTimeout(() => {
      this.run(id).catch((e: unknown) => console.error(`repo ${id}: backup failed:`, e));
    }, this.delayMs);
    timer.unref();
    this.timers.set(id, timer);
  }

  /**
   * Push the working copy to the host when it differs from the host's copy.
   * A failure is noted for the owners and tried again after the delay.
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
        const detail = `the backup of unsaved changes on the host failed at ${now()}: ${errorText(e)}`;
        console.warn(`repo ${id}: ${detail}`);
        setRepoDetail(this.db, id, detail);
        this.schedule(id);
      }
    });
  }

  /** At startup: back up every working copy that changed after its last backup. */
  async all(): Promise<void> {
    for (const { id } of allRepos(this.db)) {
      await this.run(id).catch((e: unknown) => console.error(`repo ${id}: backup failed:`, e));
    }
  }

  /** For shutdown: every backup that is due, at once. */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.timers.keys()].map((id) => this.run(id)));
  }
}
