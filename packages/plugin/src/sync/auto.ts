// Automatic sync (design doc: Working copy and Save, the plugin; Events). When
// the device syncs by itself: shortly after a local change, as soon as an
// event says another device's change moved the service's working copy (or a
// check finds it moved, while there are no events), every few minutes in any
// case, and at once at startup and when the app or the network comes back.
// One sync runs at a time. Obsidian-free, so it runs under test with fake timers.

export interface AutoSyncHost {
  /** Automatic sync is on, the device logged in with a vault chosen, and on a phone the app in the foreground. */
  enabled(): boolean;
  /** One quiet sync of every mount: the vault paths it wrote itself, or null when it failed. */
  sync(): Promise<string[] | null>;
  /** True when a mount's working copy moved since this device last synced it. */
  moved(): Promise<boolean>;
}

export interface AutoSyncTimes {
  /** After the last local change. */
  afterChangeMs: number;
  /** After an event, so that a burst of them makes one sync. */
  afterEventMs: number;
  /** Between two checks for others' changes, while there are no events. */
  checkMs: number;
  /** Between two syncs in any case, for changes no event reports, such as in `.obsidian/`. */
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
  /** Another sync is wanted once the running one ends. */
  private again = false;
  /** Paths changed while a sync ran; the ones it did not write itself call for another. */
  private readonly changedMeanwhile = new Set<string>();
  /** Events reach this device: the checks wait. */
  private eventsUp = false;

  constructor(host: AutoSyncHost, times: AutoSyncTimes = AUTO_SYNC_TIMES) {
    this.host = host;
    this.times = { ...times };
  }

  /** The pause after the last local change, from the setting "Delay before sending changes". */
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

  /** A file changed on this device: sync once changes have paused. */
  changed(path: string): void {
    if (this.running) {
      this.changedMeanwhile.add(path);
      return;
    }
    this.schedule(this.times.afterChangeMs);
  }

  /** An event: another device's change moved a working copy this device syncs. */
  remoteChanged(): void {
    if (this.timer || this.running) {
      // A sync is due or under way; one more after a running one picks the change up.
      if (this.running) this.again = true;
      return;
    }
    this.schedule(this.times.afterEventMs);
  }

  /** Events reach this device, or no longer do; once they do, a check catches up with what they missed. */
  eventsConnected(up: boolean): void {
    this.eventsUp = up;
    if (up) void this.check();
  }

  /** Sync as soon as possible: startup, the app back in the foreground, the network back. */
  now(): void {
    this.schedule(0);
  }

  /** Others' changes: sync when the working copy moved. */
  async check(): Promise<void> {
    if (this.running || !this.host.enabled()) return;
    try {
      if (await this.host.moved()) this.now();
    } catch {
      // Out of reach: the next check tries again.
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
    // The sync's own writes come back as change events; only the others call for another sync.
    const own = new Set(wrote ?? []);
    const left = [...this.changedMeanwhile].some((p) => !own.has(p));
    this.changedMeanwhile.clear();
    if (this.again) this.now();
    else if (left) this.schedule(this.times.afterChangeMs);
  }
}
