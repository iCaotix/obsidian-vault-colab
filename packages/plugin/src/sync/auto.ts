// Automatic sync (design doc: Working copy and Save, Events). The device syncs
// automatically in these conditions:
//
// - a short time after a local change
// - immediately after an event tells that a different device changed the
//   working copy on the service
// - while there are no events, when a check finds such a change
// - at intervals of some minutes, in all conditions
// - immediately when the plugin starts, and when the app or the network comes
//   back
//
// Only one sync runs at a time. This code does not use Obsidian. Thus tests can
// run it with fake timers.

export interface AutoSyncHost {
  /**
   * True if automatic sync is on and the device is logged in with a vault. On a
   * phone, the app must also be in the foreground.
   */
  enabled(): boolean;
  /** One quiet sync of all the mounts. Returns the vault paths that it wrote, or null for an error. */
  sync(): Promise<string[] | null>;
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
  /** This device gets events. The checks are off. */
  private eventsUp = false;

  constructor(host: AutoSyncHost, times: AutoSyncTimes = AUTO_SYNC_TIMES) {
    this.host = host;
    this.times = { ...times };
  }

  /** The delay after the last local change, from the setting "Delay before the plugin sends changes". */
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

  /** A file changed on this device. Sync when the changes stop. */
  changed(path: string): void {
    if (this.running) {
      this.changedMeanwhile.add(path);
      return;
    }
    this.schedule(this.times.afterChangeMs);
  }

  /** An event: a different device changed a working copy that this device syncs. */
  remoteChanged(): void {
    if (this.timer || this.running) {
      // A sync waits or runs. One more sync after this one includes the change.
      if (this.running) this.again = true;
      return;
    }
    this.schedule(this.times.afterEventMs);
  }

  /**
   * This device now gets events, or no longer gets them. When events start
   * again, a check finds the changes that had no event.
   */
  eventsConnected(up: boolean): void {
    this.eventsUp = up;
    if (up) void this.check();
  }

  /** Sync as soon as possible: the plugin starts, the app is in the foreground again, or the network is back. */
  now(): void {
    this.schedule(0);
  }

  /** Changes from other devices: sync when the working copy changed. */
  async check(): Promise<void> {
    if (this.running || !this.host.enabled()) return;
    try {
      if (await this.host.moved()) this.now();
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
    // The files that the sync wrote also cause change events. Only other paths cause a new sync.
    const own = new Set(wrote ?? []);
    const left = [...this.changedMeanwhile].some((p) => !own.has(p));
    this.changedMeanwhile.clear();
    if (this.again) this.now();
    else if (left) this.schedule(this.times.afterChangeMs);
  }
}
