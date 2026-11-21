import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { Hocuspocus, type WebSocketLike } from '@hocuspocus/server';
import nodeAdapter from 'crossws/adapters/node';
import type { Db } from './db.ts';
import { sessionUser } from './session.ts';

// Live co-editing (design doc: Live co-editing): Hocuspocus serves Yjs
// documents over a WebSocket at /live, on the service's own port. Hono's
// node-server answers HTTP; this module takes the server's upgrade requests,
// through crossws's Node adapter, which Hocuspocus itself is built on.

export const LIVE_PATH = '/live';

/** What a live connection knows about its user, set when it authenticates. */
export interface LiveContext {
  userId: number;
  username: string;
  sessionHash: string;
}

/** The largest WebSocket message; it applies before authentication, too. */
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

/** The parts of a Node server this module needs: its upgrade requests. */
export interface UpgradeSource {
  on(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
}

export class LiveServer {
  readonly hocuspocus: Hocuspocus<LiveContext>;
  private readonly ws: ReturnType<typeof nodeAdapter>;

  constructor(db: Db) {
    this.hocuspocus = new Hocuspocus<LiveContext>({
      name: 'vault-colab',
      quiet: true,
      // A socket that has not authenticated within this time is closed.
      authenticationTimeout: 10_000,
      // The plugin sends its session token in Hocuspocus's first message, never in the URL.
      async onAuthenticate({ token }) {
        const session = sessionUser(db, token);
        if (!session) throw new Error('unauthenticated');
        return { userId: session.user.id, username: session.user.username, sessionHash: session.sessionHash };
      },
    });

    const connections = new WeakMap<object, ReturnType<Hocuspocus<LiveContext>['handleConnection']>>();
    this.ws = nodeAdapter({
      serverOptions: { maxPayload: MAX_MESSAGE_BYTES },
      hooks: {
        open: (peer) => {
          const socket = peer.websocket as unknown as WebSocketLike & { on?(event: 'pong', fn: () => void): void };
          const connection = this.hocuspocus.handleConnection(socket, peer.request as Request);
          connections.set(peer, connection);
          // Pongs count as activity, so a quiet but healthy client is not timed out.
          socket.on?.('pong', () => connection.touch());
        },
        message: (peer, message) => connections.get(peer)?.handleMessage(message.uint8Array()),
        close: (peer, event) =>
          connections.get(peer)?.handleClose({ code: event.code ?? 1000, reason: event.reason ?? '' }),
        error: (peer, error) => console.error(`live connection ${peer.id}:`, error),
      },
    });
  }

  /** Take the server's WebSocket upgrades: /live is served, anything else gets 404. */
  attach(server: UpgradeSource): void {
    server.on('upgrade', (req, socket, head) => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (path !== LIVE_PATH) {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      this.ws.handleUpgrade(req, socket, head).catch((e: unknown) => {
        console.error('live upgrade failed:', e);
        socket.destroy();
      });
    });
  }

  /** Close every live connection, for shutdown. */
  close(): void {
    this.hocuspocus.closeConnections();
    this.ws.closeAll(1001, 'service stopping');
  }
}
