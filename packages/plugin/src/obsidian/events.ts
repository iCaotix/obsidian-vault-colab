import { EventsClient } from '../sync/events.ts';
import type { Core } from './core.ts';

// One socket to the home service, and one to each peer service that has remote
// mounts of the vault (docs/design/working-copy.md, Events). While a socket is
// not connected, the timers of automatic sync find the changes.

export interface EventsWiring {
  /** The ids are those of the home service. */
  changed(mounts: { id: number; head: string | null }[]): void;
  /** Automatic sync uses only events if `allUp` is true. */
  connected(allUp: boolean): void;
}

export class EventSockets {
  private readonly core: Core;
  private readonly wiring: EventsWiring;
  private readonly home: EventsClient;
  /** The sockets to peer services, by service name. */
  private readonly remote = new Map<string, EventsClient>();
  /** By service name, with '' for the home service. */
  private readonly up = new Map<string, boolean>();

  constructor(core: Core, wiring: EventsWiring) {
    this.core = core;
    this.wiring = wiring;
    this.home = new EventsClient({
      serviceUrl: () => core.api.baseUrl,
      token: () => core.settings.token,
      changed: (mounts) => wiring.changed(mounts),
      connected: (up) => this.connected('', up),
    });
    core.onMe(() => this.updateRemote());
    core.onForget(() => this.stop());
  }

  start(): void {
    if (this.core.settings.token) this.home.start();
  }

  /** There is a new session at the home service. The sockets to the peers wait for sessions there. */
  restart(): void {
    this.stopRemote();
    this.home.stop();
    this.home.start();
  }

  stop(): void {
    this.home.stop();
    this.stopRemote();
  }

  /** `fresh` closes the sockets and opens new ones. */
  wake(fresh: boolean): void {
    this.home.wake(fresh);
    for (const e of this.remote.values()) e.wake(fresh);
  }

  renewed(service: string): void {
    const client = this.remote.get(service);
    if (client) {
      client.stop();
      client.start();
    } else this.updateRemote();
  }

  private connected(service: string, up: boolean): void {
    this.up.set(service, up);
    this.wiring.connected([...this.up.values()].every(Boolean));
  }

  private updateRemote(): void {
    const { settings, services } = this.core;
    const wanted = new Set(settings.token ? services.services().map((s) => s.name) : []);
    for (const [name, client] of this.remote) {
      if (wanted.has(name)) continue;
      client.stop();
      this.remote.delete(name);
      this.up.delete(name);
    }
    for (const name of wanted) {
      if (this.remote.has(name) || !settings.remoteSessions[name]?.token) continue;
      const client = new EventsClient({
        serviceUrl: () => this.core.settings.remoteSessions[name]?.url ?? '',
        token: () => this.core.settings.remoteSessions[name]?.token ?? null,
        // The mount ids in the event are those of the peer.
        changed: (mounts) =>
          this.wiring.changed(
            mounts.flatMap((m) => {
              const id = this.core.services.homeId(name, m.id);
              return id === undefined ? [] : [{ id, head: m.head }];
            }),
          ),
        connected: (up) => this.connected(name, up),
      });
      this.remote.set(name, client);
      this.connected(name, false);
      client.start();
    }
  }

  /** The sockets open again when /me gives their services and there are sessions there. */
  stopRemote(): void {
    for (const [name, client] of this.remote) {
      client.stop();
      this.up.delete(name);
    }
    this.remote.clear();
  }
}
