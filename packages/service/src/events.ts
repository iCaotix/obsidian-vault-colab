import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { EventMessage } from '@vault-colab/shared';
import nodeAdapter from 'crossws/adapters/node';
import type { Db } from './db.ts';
import type { RepoManager, WorkMove } from './repos.ts';
import { sessionActive, sessionUser } from './session.ts';
import { mountsReaching } from './store/mounts.ts';

// Events (design doc: Events): a WebSocket at /events on the same port as the
// service. It tells devices to sync immediately, and not at their next timer. A
// device waits for a pause and then sends its changes in one request. That
// request changes the working copy of the repo. Each device that has a changed
// path in one of its mounts gets `changed` with the mount and its new head.
// Events contain no content, and the device does a usual sync.

export interface EventOptions {
  /**
   * The minimum time between two events for the writes of live notes, for each
   * repo. The editors of the note see these writes live.
   */
  liveThrottleMs?: number;
  /** The maximum number of open event sockets for one user, on all devices. */
  socketsPerUser?: number;
  /** The service closes a socket that does not authenticate in this time. */
  authTimeoutMs?: number;
}

interface Socket {
  peer: { send(data: string): unknown; close(code?: number, reason?: string): void };
  userId: number | null;
  sessionHash: string | null;
  timer: NodeJS.Timeout | null;
}

/** A mount that can get events about a repo: its user and its folder. */
interface Listener {
  mount_id: number;
  user_id: number;
  /** Share mounts: the shared folder, with `/` at the end. Null for a root mount. */
  prefix: string | null;
}

/** The first message is the session token. The service reads no other messages. */
const MAX_MESSAGE_BYTES = 4 * 1024;

export class EventServer {
  private readonly db: Db;
  private readonly repos: RepoManager;
  private readonly ws: ReturnType<typeof nodeAdapter>;
  private readonly sockets = new Map<string, Socket>();
  private readonly liveThrottleMs: number;
  /** Live writes that wait, for each repo: the commit of the working copy before the first of them. */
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
          let session: ReturnType<typeof sessionUser> = null;
          try {
            if (typeof token === 'string') session = sessionUser(db, token);
          } catch (e) {
            // No code catches an error from a WebSocket listener. The device tries again later.
            console.error(`events connection ${peer.id}: the login was not successful:`, e);
            peer.close(1011, 'internal');
            return;
          }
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
    // If a session ended or an account is disabled, its events stop immediately.
    onAccessChange(() => this.recheck());
  }

  /** A WebSocket upgrade to /events. */
  readonly upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    this.ws.handleUpgrade(req, socket, head).catch((e: unknown) => {
      console.error('events upgrade error:', e);
      socket.destroy();
    });
  };

  private moved(move: WorkMove): void {
    if (this.closed) return;
    const held = this.heldLive.get(move.repoId);
    if (move.live) {
      // The first live write starts the delay. Later writes only change its end.
      if (held) return;
      const timer = setTimeout(() => {
        this.heldLive.delete(move.repoId);
        void this.tell(move.repoId, move.before);
      }, this.liveThrottleMs);
      timer.unref();
      this.heldLive.set(move.repoId, { before: move.before, timer });
      return;
    }
    // All other changes go out immediately, together with the live writes that wait.
    if (held) {
      clearTimeout(held.timer);
      this.heldLive.delete(move.repoId);
    }
    void this.tell(move.repoId, held ? held.before : move.before);
  }

  /** Tell each device that has a mount with a path that changed after `before`. */
  private async tell(repoId: number, before: string | null): Promise<void> {
    try {
      const head = this.repos.lastWorkOf(repoId);
      const paths = await this.repos.changedPaths(repoId, before, head);
      // A save changes the working copy commit but no files. Only the devices of the owners must have the new head.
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

  /**
   * The mounts with access to a repo under the access rules: the root mounts of
   * its owners, and the mounts of active shares.
   */
  private listeners(repoId: number): Listener[] {
    return mountsReaching(this.db, repoId);
  }

  /** Close all the sockets that have an ended session or a disabled account. */
  private recheck(): void {
    for (const socket of this.sockets.values()) {
      if (socket.sessionHash && !sessionActive(this.db, socket.sessionHash)) socket.peer.close(4403, 'revoked');
    }
  }

  /** For the status on the admin page: the number of open event sockets. */
  stats(): { sockets: number } {
    return { sockets: this.sockets.size };
  }

  close(): void {
    this.closed = true;
    for (const held of this.heldLive.values()) clearTimeout(held.timer);
    this.heldLive.clear();
    this.ws.closeAll(1001, 'the service stops');
  }
}
