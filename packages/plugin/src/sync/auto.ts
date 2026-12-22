// Automatic sync (docs/design/working-copy.md), with only one sync at a time.
// This code does not use Obsidian. Thus tests can run it with fake timers.

export interface AutoSyncHost {
  /** Also false on a phone while the app is not in the foreground. */
  enabled(): boolean;
  /** One quiet sync of all the mounts. Returns the vault paths that it wrote, or null for an error. */
  sync(): Promise<string[] | null>;
  /** True if the last sync had an error. The service can then be without changes of this device. */
  failed(): boolean;
  /** True when the working copy of a mount changed after the last sync of this device. */
  moved(): Promise<boolean>;
}

export interface AutoSyncTimes {
  /** The delay after the last local change. */
  afterChangeMs: number;
  /** The delay after an event. Thus a group of events causes only one sync. */
  afterEventMs: number;
  /** The time between two checks for changes from other devices, while there are no events. */
  checkMs: number;
  /** The maximum time between two syncs, for changes without an event, for example in `.obsidian/`. */
  fullMs: number;
}

export const AUTO_SYNC_TIMES: AutoSyncTimes = {
  afterChangeMs: 2_000,
  afterEventMs: 1_000,
  checkMs: 30_000,
  fullMs: 300_000,
};

export class AutoSync {
  private readonly host: AutoSyncHost;
  private readonly times: AutoSyncTimes;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private intervals: ReturnType<typeof setInterval>[] = [];
  private running = false;
  /** A new sync is necessary after the sync that runs now. */
  private again = false;
  /** Paths that changed while a sync ran. If the sync did not write all of them, a new sync is necessary. */
  private readonly changedMeanwhile = new Set<string>();
  /** A check during a sync. If that sync has an error, the check can be the only signal that the service is back. */
  private checkLater = false;
  /** This device gets events. The checks are off. */
  private eventsUp = false;

  constructor(host: AutoSyncHost, times: AutoSyncTimes = AUTO_SYNC_TIMES) {
    this.host = host;
    this.times = { ...times };
  }

  setChangeDelay(ms: number): void {
    this.times.afterChangeMs = ms;
  }

  start(): void {
    this.stop();
    this.intervals = [
      setInterval(() => {
        if (!this.eventsUp) void this.check();
      }, this.times.checkMs),
      setInterval(() => this.now(), this.times.fullMs),
    ];
  }

  stop(): void {
    for (const i of this.intervals) clearInterval(i);
    this.intervals = [];
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  changed(path: string): void {
    if (this.running) {
      this.changedMeanwhile.add(path);
      return;
    }
    this.schedule(this.times.afterChangeMs);
  }

  remoteChanged(): void {
    if (this.timer || this.running) {
      // A sync waits or runs. One more sync after this one includes the change.
      if (this.running) this.again = true;
      return;
    }
    this.schedule(this.times.afterEventMs);
  }

  /** When events start again, a check finds the changes that had no event. */
  eventsConnected(up: boolean): void {
    this.eventsUp = up;
    if (up) void this.check();
  }

  now(): void {
    this.schedule(0);
  }

  async check(): Promise<void> {
    if (this.running) this.checkLater = true;
    if (this.running || !this.host.enabled()) return;
    try {
      // An answer also shows that there is a connection to the service again.
      if ((await this.host.moved()) || this.host.failed()) this.now();
    } catch {
      // No connection: the next check tries again.
    }
  }

  private schedule(ms: number): void {
    if (this.running) {
      this.again = true;
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run(), ms);
  }

  private async run(): Promise<void> {
    this.timer = null;
    if (this.running || !this.host.enabled()) return;
    this.running = true;
    this.again = false;
    this.changedMeanwhile.clear();
    let wrote: string[] | null = null;
    try {
      wrote = await this.host.sync();
    } finally {
      this.running = false;
    }
    // The files that the sync wrote also cause change events.
    const own = new Set(wrote ?? []);
    const left = [...this.changedMeanwhile].some((p) => !own.has(p));
    this.changedMeanwhile.clear();
    const checkLater = this.checkLater;
    this.checkLater = false;
    if (this.again) this.now();
    else if (checkLater && this.host.failed()) this.schedule(this.times.afterEventMs);
    else if (left) this.schedule(this.times.afterChangeMs);
  }
}
