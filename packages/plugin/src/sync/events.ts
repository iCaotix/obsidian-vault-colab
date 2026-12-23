import { EVENTS_PATH, type EventMessage } from '@vault-collab/shared';

// One WebSocket to /events of the service while the device is logged in (design
// doc: Events). This code does not use Obsidian, and the caller gives it the
// WebSocket class. Thus tests can run it.

export interface EventsClientOptions {
  serviceUrl: () => string;
  token: () => string | null;
  changed: (mounts: { id: number; head: string | null }[]) => void;
  connected: (up: boolean) => void;
  WebSocket?: typeof WebSocket;
}

/** The last delay applies to all later retries. */
const RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
/** The service rejected the session. There are no more retries until the next login. */
const REFUSED = new Set([4401, 4403]);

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

  /** With `fresh`, close the current socket, because it can be lost and give no signal. */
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
