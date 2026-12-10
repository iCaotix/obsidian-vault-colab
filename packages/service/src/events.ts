import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { EventMessage } from '@vault-colab/shared';
import nodeAdapter from 'crossws/adapters/node';
import type { Db } from './db.ts';
import type { RepoManager, WorkMove } from './repos.ts';
import { sessionActive, sessionUser } from './session.ts';

// Events (design doc: Events): a WebSocket at /events on the service's own
// port that tells devices to sync now, instead of on a timer. A device's
// changes, held back until a pause, reach the service as one changes request;
// that moves the repo's working copy, and every device whose mounts reach a
// changed path hears `changed` with the mount and its new head. Events carry
// no content: the device syncs as always.

export interface EventOptions {
  /** A live note's writes tell devices at most this often per repo: its editors see them live already. */
  liveThrottleMs?: number;
  /** Event sockets one user may have open, across devices. */
  socketsPerUser?: number;
  /** A socket that has not authenticated within this time is closed. */
  authTimeoutMs?: number;
}

interface Socket {
  peer: { send(data: string): unknown; close(code?: number, reason?: string): void };
  userId: number | null;
  sessionHash: string | null;
  timer: NodeJS.Timeout | null;
}

/** A mount that may hear about a repo: whose it is, and the folder it reaches. */
interface Listener {
  mount_id: number;
  user_id: number;
  /** Share mounts: the shared folder, ending in `/`; null for a root mount. */
  prefix: string | null;
}

/** The first message is the session token, and nothing else is read. */
const MAX_MESSAGE_BYTES = 4 * 1024;

export class EventServer {
  private readonly db: Db;
  private readonly repos: RepoManager;
  private readonly ws: ReturnType<typeof nodeAdapter>;
  private readonly sockets = new Map<string, Socket>();
  private readonly liveThrottleMs: number;
  /** Live writes held back per repo: the commit the working copy had before the first of them. */
  private readonly heldLive = new Map<number, { before: string | null; timer: NodeJS.Timeout }>();
  private closed = false;

  constructor(db: Db, repos: RepoManager, onAccessChange: (listener: () => void) => void, options: EventOptions = {}) {
    this.db = db;
    this.repos = repos;
    this.liveThrottleMs = options.liveThrottleMs ?? 30_000;
    const socketsPerUser = options.socketsPerUser ?? 20;
    const authTimeoutMs = options.authTimeoutMs ?? 10_000;

    this.ws = nodeAdapter({
      serverOptions: { maxPayload: MAX_MESSAGE_BYTES },
      hooks: {
        open: (peer) => {
          const socket: Socket = { peer, userId: null, sessionHash: null, timer: null };
          socket.timer = setTimeout(() => peer.close(4401, 'unauthenticated'), authTimeoutMs);
          socket.timer.unref();
          this.sockets.set(peer.id, socket);
        },
        message: (peer, message) => {
          const socket = this.sockets.get(peer.id);
          if (!socket || socket.userId !== null) return;
          let token: unknown;
          try {
            token = (JSON.parse(message.text()) as { token?: unknown }).token;
          } catch {
            token = null;
          }
          const session = typeof token === 'string' ? sessionUser(db, token) : null;
          if (!session) {
            peer.close(4401, 'unauthenticated');
            return;
          }
          const mine = [...this.sockets.values()].filter((s) => s.userId === session.user.id).length;
          if (mine >= socketsPerUser) {
            peer.close(4429, 'too_many_connections');
            return;
          }
          if (socket.timer) clearTimeout(socket.timer);
          socket.timer = null;
          socket.userId = session.user.id;
          socket.sessionHash = session.sessionHash;
          peer.send(JSON.stringify({ event: 'ready' } satisfies EventMessage));
        },
        close: (peer) => {
          const socket = this.sockets.get(peer.id);
          if (socket?.timer) clearTimeout(socket.timer);
          this.sockets.delete(peer.id);
        },
        error: (peer, error) => console.error(`events connection ${peer.id}:`, error),
      },
    });

    repos.onWorkMove((move) => this.moved(move));
    // A session that ended or an account disabled loses its events at once.
    onAccessChange(() => this.recheck());
  }

  /** A WebSocket upgrade to /events. */
  readonly upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    this.ws.handleUpgrade(req, socket, head).catch((e: unknown) => {
      console.error('events upgrade failed:', e);
      socket.destroy();
    });
  };

  private moved(move: WorkMove): void {
    if (this.closed) return;
    const held = this.heldLive.get(move.repoId);
    if (move.live) {
      // The first live write starts the wait; later ones only move where it ends.
      if (held) return;
      const timer = setTimeout(() => {
        this.heldLive.delete(move.repoId);
        void this.tell(move.repoId, move.before);
      }, this.liveThrottleMs);
      timer.unref();
      this.heldLive.set(move.repoId, { before: move.before, timer });
      return;
    }
    // Anything else goes out at once, together with live writes held back.
    if (held) {
      clearTimeout(held.timer);
      this.heldLive.delete(move.repoId);
    }
    void this.tell(move.repoId, held ? held.before : move.before);
  }

  /** Tell every device whose mounts reach a path that changed since `before`. */
  private async tell(repoId: number, before: string | null): Promise<void> {
    try {
      const head = this.repos.lastWorkOf(repoId);
      const paths = await this.repos.changedPaths(repoId, before, head);
      // A save moves the working copy without changing a file: only its owners' devices need the new head.
      const reaches = (prefix: string | null) =>
        prefix === null || paths === null || paths.some((p) => p.startsWith(prefix));
      const byUser = new Map<number, { id: number; head: string | null }[]>();
      for (const l of this.listeners(repoId)) {
        if (!reaches(l.prefix)) continue;
        const list = byUser.get(l.user_id) ?? [];
        list.push({ id: l.mount_id, head });
        byUser.set(l.user_id, list);
      }
      for (const socket of this.sockets.values()) {
        const mounts = socket.userId === null ? undefined : byUser.get(socket.userId);
        if (mounts) socket.peer.send(JSON.stringify({ event: 'changed', mounts } satisfies EventMessage));
      }
    } catch (e) {
      console.error(`events for repo ${repoId}:`, e);
    }
  }

  /** The mounts that reach a repo under the access rules: its owners' root mounts, active shares' mounts. */
  private listeners(repoId: number): Listener[] {
    return this.db.all<Listener>(
      `SELECT m.id AS mount_id, v.user_id, NULL AS prefix
         FROM mounts m JOIN vaults v ON v.id = m.vault_id
         JOIN repo_owners o ON o.repo_id = m.repo_id AND o.user_id = v.user_id
        WHERE m.kind = 'root' AND m.repo_id = ?
       UNION ALL
       SELECT m.id, v.user_id, s.path
         FROM mounts m JOIN vaults v ON v.id = m.vault_id JOIN shares s ON s.id = m.share_id
        WHERE m.kind = 'share' AND s.repo_id = ? AND s.recipient_id = v.user_id AND s.state IN ('active', 'broken')`,
      repoId,
      repoId,
    );
  }

  /** Close every socket whose session ended or whose account was disabled. */
  private recheck(): void {
    for (const socket of this.sockets.values()) {
      if (socket.sessionHash && !sessionActive(this.db, socket.sessionHash)) socket.peer.close(4403, 'revoked');
    }
  }

  /** For the admin page's status: open event sockets. */
  stats(): { sockets: number } {
    return { sockets: this.sockets.size };
  }

  close(): void {
    this.closed = true;
    for (const held of this.heldLive.values()) clearTimeout(held.timer);
    this.heldLive.clear();
    this.ws.closeAll(1001, 'service stopping');
  }
}
