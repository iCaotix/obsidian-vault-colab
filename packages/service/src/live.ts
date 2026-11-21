import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { Hocuspocus, type WebSocketLike } from '@hocuspocus/server';
import { LIVE_PATH, type ShareMode } from '@vault-colab/shared';
import nodeAdapter from 'crossws/adapters/node';
import type { Db } from './db.ts';
import { sessionUser } from './session.ts';

// Live co-editing (design doc: Live co-editing): Hocuspocus serves Yjs
// documents over a WebSocket at /live, on the service's own port. Hono's
// node-server answers HTTP; this module takes the server's upgrade requests,
// through crossws's Node adapter, which Hocuspocus itself is built on.

/** What a live connection knows about its user and document, set when it authenticates. */
export interface LiveContext {
  userId: number;
  username: string;
  sessionHash: string;
  repoId: number;
  /** Repo path of the document's file. */
  path: string;
  mode: ShareMode;
}

/** A user's access to a live document now, or null; createApp's liveAccess. */
export type LiveAccess = (
  userId: number,
  documentId: string,
) => { repoId: number; path: string; mode: ShareMode } | null;

/**
 * A refusal the client sees as its reason. Hocuspocus logs a hook's error with
 * its stack when it has a message; a refusal is routine and stays quiet.
 */
const refused = (reason: 'unauthenticated' | 'forbidden') => Object.assign(new Error(), { reason });

/** The largest WebSocket message; it applies before authentication, too. */
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

/** The parts of a Node server this module needs: its upgrade requests. */
export interface UpgradeSource {
  on(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
}

export class LiveServer {
  readonly hocuspocus: Hocuspocus<LiveContext>;
  private readonly ws: ReturnType<typeof nodeAdapter>;

  constructor(db: Db, access: LiveAccess) {
    this.hocuspocus = new Hocuspocus<LiveContext>({
      name: 'vault-colab',
      quiet: true,
      // A socket that has not authenticated within this time is closed.
      authenticationTimeout: 10_000,
      // Design doc: Access over the WebSocket. Every document a connection opens
      // is authenticated on its own: the session token from Hocuspocus's first
      // message, never the URL; an id issued to this user through a mount that
      // still reaches the file; read-only for a read-only share.
      async onAuthenticate({ token, documentName, connectionConfig }): Promise<LiveContext> {
        const session = sessionUser(db, token);
        if (!session) throw refused('unauthenticated');
        const granted = access(session.user.id, documentName);
        if (!granted) throw refused('forbidden');
        if (granted.mode === 'ro') connectionConfig.readOnly = true;
        return {
          userId: session.user.id,
          username: session.user.username,
          sessionHash: session.sessionHash,
          ...granted,
        };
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
