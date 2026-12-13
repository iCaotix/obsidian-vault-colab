import type { LiveManager, LiveNote } from './manager.ts';

// Live co-editing with more than one service (federation). There is one
// LiveManager, and thus one WebSocket, for each service that has open notes.
// The home service has the key ''. For the editors, the managers are one
// object.

export class LiveManagers {
  private readonly make: (service: string) => LiveManager;
  private readonly managers = new Map<string, LiveManager>();
  private readonly waiting = new Set<() => void>();

  constructor(make: (service: string) => LiveManager) {
    this.make = make;
  }

  /** The manager of a service ('' for the home service). The first use makes it. */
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

  /** An editor that waits for a new binding. It gets a call when the app or the network comes back. */
  onWake(listener: () => void): () => void {
    this.waiting.add(listener);
    return () => this.waiting.delete(listener);
  }

  wake(reconnect: boolean): void {
    for (const m of this.managers.values()) m.wake(reconnect);
    // This runs after the notes end. Thus their editors are also in the group that waits.
    queueMicrotask(() => {
      for (const listener of [...this.waiting]) listener();
    });
  }

  /** Close all the notes of all the services, or only of `service` if it is given. */
  closeAll(service?: string): void {
    for (const [key, m] of this.managers) {
      if (service === undefined || key === service) m.closeAll();
    }
  }
}
