import { EventsClient } from '../sync/events.ts';
import type { Core } from './core.ts';

// Events (design doc: Events): the service says when to sync, over a socket
// to home and one to each peer service the vault has remote mounts at. The
// timers of automatic sync stand in while a socket is down.

export interface EventsWiring {
  /** These mounts' working copies moved, by their ids at home. */
  changed(mounts: { id: number; head: string | null }[]): void;
  /** Whether every socket is up: automatic sync relies on events only then. */
  connected(allUp: boolean): void;
}

export class EventSockets {
  private readonly core: Core;
  private readonly wiring: EventsWiring;
  private readonly home: EventsClient;
  /** Events from peer services, for remote mounts, by service name. */
  private readonly remote = new Map<string, EventsClient>();
  /** Which sockets are up, '' for home. */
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

  /** Home's socket, once there is a session. */
  start(): void {
    if (this.core.settings.token) this.home.start();
  }

  /** A new session at home: its socket starts again, and the peers' wait for sessions there. */
  restart(): void {
    this.stopRemote();
    this.home.stop();
    this.home.start();
  }

  stop(): void {
    this.home.stop();
    this.stopRemote();
  }

  /** The app came back to the foreground, or online; `fresh` drops the sockets and opens them anew. */
  wake(fresh: boolean): void {
    this.home.wake(fresh);
    for (const e of this.remote.values()) e.wake(fresh);
  }

  /** A new session at a peer service: its socket starts again with it. */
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

  /** A socket per peer service the vault has remote mounts at, once there is a session there. */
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
        // Its mount ids are the peer's: the device knows them by their ids at home.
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

  /** The peers' sockets stop, until /me names their services again with sessions there. */
  stopRemote(): void {
    for (const [name, client] of this.remote) {
      client.stop();
      this.up.delete(name);
    }
    this.remote.clear();
  }
}
