import { EventsClient } from '../sync/events.ts';
import type { Core } from './core.ts';

// Events (design doc: Events). The service tells the device when to sync. There
// is one socket to the home service, and one to each peer service that has
// remote mounts of the vault. While a socket is not connected, the timers of
// automatic sync do this.

export interface EventsWiring {
  /** The working copies of these mounts changed. The ids are those of the home service. */
  changed(mounts: { id: number; head: string | null }[]): void;
  /** True if all the sockets are connected. Automatic sync uses only events in that condition. */
  connected(allUp: boolean): void;
}

export class EventSockets {
  private readonly core: Core;
  private readonly wiring: EventsWiring;
  private readonly home: EventsClient;
  /** Events from peer services, for remote mounts, by service name. */
  private readonly remote = new Map<string, EventsClient>();
  /** The sockets that are connected, with '' for the home service. */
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

  /** Opens the socket to the home service, when there is a session. */
  start(): void {
    if (this.core.settings.token) this.home.start();
  }

  /**
   * There is a new session at the home service. Its socket starts again. The
   * sockets to the peers wait for sessions there.
   */
  restart(): void {
    this.stopRemote();
    this.home.stop();
    this.home.start();
  }

  stop(): void {
    this.home.stop();
    this.stopRemote();
  }

  /** The app is in the foreground or online again. `fresh` closes the sockets and opens new ones. */
  wake(fresh: boolean): void {
    this.home.wake(fresh);
    for (const e of this.remote.values()) e.wake(fresh);
  }

  /** There is a new session at a peer service. Its socket starts again with the new session. */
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

  /** Makes one socket for each peer service that has remote mounts of the vault, when there is a session there. */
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
        // The mount ids in the event are those of the peer. The device uses the ids of the home service.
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

  /** Closes the sockets to the peers, until /me gives their services again and there are sessions there. */
  stopRemote(): void {
    for (const [name, client] of this.remote) {
      client.stop();
      this.up.delete(name);
    }
    this.remote.clear();
  }
}
