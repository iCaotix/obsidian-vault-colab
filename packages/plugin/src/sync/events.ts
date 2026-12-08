import { EVENTS_PATH, type EventMessage } from '@vault-colab/shared';

// The device's side of events (design doc: Events): one WebSocket to the
// service's /events while logged in. The service says which mounts' working
// copies moved; the plugin syncs them now instead of at its next check.
// Obsidian-free, with the WebSocket class handed in, so it runs under test.

export interface EventsClientOptions {
  serviceUrl: () => string;
  token: () => string | null;
  /** Mounts whose working copies moved, with their new heads. */
  changed: (mounts: { id: number; head: string | null }[]) => void;
  /** The socket is up and authenticated, or down. */
  connected: (up: boolean) => void;
  WebSocket?: typeof WebSocket;
}

/** Tries again after these, then every 60 seconds, while the service is out of reach. */
const RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
/** The service refused the session: no use trying again until the next login. */
const REFUSED = new Set([4401, 4403]);

/** The events URL for a service URL: ws:// or wss://, with /events. */
export function eventsUrl(serviceUrl: string): string {
  const url = new URL(serviceUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = `${url.pathname.replace(/\/+$/, '')}${EVENTS_PATH}`;
  return url.toString();
}

export class EventsClient {
  private readonly opts: EventsClientOptions;
  private ws: WebSocket | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private attempts = 0;
  private running = false;
  private up = false;

  constructor(opts: EventsClientOptions) {
    this.opts = opts;
  }

  get connected(): boolean {
    return this.up;
  }

  /** Connect, and stay connected until stop(). */
  start(): void {
    this.running = true;
    this.attempts = 0;
    this.connect();
  }

  stop(): void {
    this.running = false;
    this.cancelRetry();
    const ws = this.ws;
    this.ws = null;
    ws?.close(1000);
    this.setUp(false);
  }

  /**
   * The app or the network came back. Without a socket, connect at once; with
   * `fresh`, drop the one there is, which may be dead without knowing it.
   */
  wake(fresh: boolean): void {
    if (!this.running) return;
    if (this.ws && !fresh) return;
    const ws = this.ws;
    this.ws = null;
    ws?.close(1000);
    this.setUp(false);
    this.attempts = 0;
    this.connect();
  }

  private connect(): void {
    this.cancelRetry();
    const token = this.opts.token();
    if (!this.running || !token || this.ws) return;
    const Impl = this.opts.WebSocket ?? WebSocket;
    let ws: WebSocket;
    try {
      ws = new Impl(eventsUrl(this.opts.serviceUrl()));
    } catch {
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    ws.addEventListener('open', () => ws.send(JSON.stringify({ token })));
    ws.addEventListener('message', (m) => {
      if (this.ws !== ws) return;
      let msg: EventMessage;
      try {
        msg = JSON.parse(String(m.data)) as EventMessage;
      } catch {
        return;
      }
      if (msg.event === 'ready') {
        this.attempts = 0;
        this.setUp(true);
      } else if (msg.event === 'changed' && Array.isArray(msg.mounts)) {
        this.opts.changed(msg.mounts);
      }
    });
    ws.addEventListener('close', (e) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.setUp(false);
      if (!REFUSED.has(e.code)) this.scheduleRetry();
    });
  }

  private setUp(up: boolean): void {
    if (this.up === up) return;
    this.up = up;
    this.opts.connected(up);
  }

  private scheduleRetry(): void {
    if (!this.running || this.retry) return;
    const delay = RETRY_MS[Math.min(this.attempts++, RETRY_MS.length - 1)]!;
    this.retry = setTimeout(() => {
      this.retry = null;
      this.connect();
    }, delay);
  }

  private cancelRetry(): void {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
  }
}
