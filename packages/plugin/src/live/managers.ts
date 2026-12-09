import type { LiveManager, LiveNote } from './manager.ts';

// Live co-editing with several services (federation): one LiveManager, and
// so one WebSocket, per service whose notes are open; the home service's
// under the key ''. The editors see them as one.

export class LiveManagers {
  private readonly make: (service: string) => LiveManager;
  private readonly managers = new Map<string, LiveManager>();
  private readonly waiting = new Set<() => void>();

  constructor(make: (service: string) => LiveManager) {
    this.make = make;
  }

  /** The manager of a service, '' for home; made on first use. */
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

  /** Document ids differ between services, so only the manager holding the note acts. */
  release(note: LiveNote): void {
    for (const m of this.managers.values()) m.release(note);
  }

  /** An editor waiting to bind again, woken when the app or the network comes back. */
  onWake(listener: () => void): () => void {
    this.waiting.add(listener);
    return () => this.waiting.delete(listener);
  }

  wake(reconnect: boolean): void {
    for (const m of this.managers.values()) m.wake(reconnect);
    // After the notes ended, so their editors are among the waiting.
    queueMicrotask(() => {
      for (const listener of [...this.waiting]) listener();
    });
  }

  /** Close every note of every service; `service` alone, when given. */
  closeAll(service?: string): void {
    for (const [key, m] of this.managers) {
      if (service === undefined || key === service) m.closeAll();
    }
  }
}
