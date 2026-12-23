import type { LiveManager, LiveNote } from './manager.ts';

// One LiveManager for each service that has open notes (federation). The home
// service has the key ''. For the editors, the managers are one object.

export class LiveManagers {
  private readonly make: (service: string) => LiveManager;
  private readonly managers = new Map<string, LiveManager>();
  private readonly waiting = new Set<() => void>();

  constructor(make: (service: string) => LiveManager) {
    this.make = make;
  }

  get(service: string): LiveManager {
    let m = this.managers.get(service);
    if (!m) {
      m = this.make(service);
      this.managers.set(service, m);
    }
    return m;
  }

  find(path: string): LiveNote | null {
    for (const m of this.managers.values()) {
      const note = m.find(path);
      if (note) return note;
    }
    return null;
  }

  /** Document ids are different for each service. Thus only the manager that has the note does an action. */
  release(note: LiveNote): void {
    for (const m of this.managers.values()) m.release(note);
  }

  /** For an editor that waits for a new binding. */
  onWake(listener: () => void): () => void {
    this.waiting.add(listener);
    return () => this.waiting.delete(listener);
  }

  /**
   * The app is in the foreground again, or the network is back. The editors that
   * wait bind again immediately, and not at their next retry.
   */
  wake(reconnect: boolean): void {
    if (reconnect) for (const m of this.managers.values()) m.reconnect();
    // This runs after the notes end. Thus their editors are also in the group that waits.
    queueMicrotask(() => {
      for (const listener of [...this.waiting]) listener();
    });
  }

  /** All the services, or only `service` if it is given. */
  closeAll(service?: string): void {
    for (const [key, m] of this.managers) {
      if (service === undefined || key === service) m.closeAll();
    }
  }
}
