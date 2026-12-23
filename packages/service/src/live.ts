import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { type Document, Hocuspocus, type LocalTransactionOrigin, type WebSocketLike } from '@hocuspocus/server';
import { conflictPath, LIVE_PATH, LIVE_TEXT, mergeClean, type ShareMode, textEdits } from '@vault-collab/shared';
import nodeAdapter from 'crossws/adapters/node';
import type { Db } from './db.ts';
import { ConflictError } from './git/commit.ts';
import { RateLimiter } from './ratelimit.ts';
import { sessionActive, sessionUser } from './session.ts';
import { type LiveBase, LiveStore } from './store/live.ts';
import { routeUpgrades, type UpgradeSource } from './upgrades.ts';

// Live co-editing (docs/design/live-editing.md). Hocuspocus gives access to Yjs
// documents through a WebSocket at /live, on the same port as the service.

export interface LiveGrant {
  repoId: number;
  path: string;
  mode: ShareMode;
}

export interface LiveContext extends LiveGrant {
  userId: number;
  username: string;
  sessionHash: string;
}

/** The functions of the service for live documents (domain/live.ts). */
export interface LiveBackend {
  access(userId: number, documentId: string): LiveGrant | null;
  /** Null when the id is not known. */
  locate(documentId: string): { repoId: number; path: string } | null;
  username(userId: number): string | null;
  /** Runs after each fetch or commit that changes the head of a repo. The listener must not wait for the repo. */
  onHeadChange(listener: (repoId: number) => void): void;
  /** Runs after each change that can remove access: shares, owners, accounts, sessions, mounts. */
  onAccessChange(listener: () => void): void;
  /** A maximum of one fetch in each fetch interval. onHeadChange gets a new head. */
  refresh(repoId: number): Promise<void>;
  /** If the file does not exist, the text is empty and the sha is null. */
  load(repoId: number, path: string): Promise<{ text: string; sha: string | null }>;
  /**
   * Writes `text` into the working copy. The file there must have the blob
   * `base`. If `base` is null, the file must not exist. `typed` is the number of
   * bytes that each user typed after the last write. Throws ConflictError when the
   * file changed. Returns the new blob sha.
   */
  commit(
    repoId: number,
    path: string,
    base: string | null,
    text: string,
    typed: ReadonlyMap<number, number>,
  ): Promise<string>;
}

export interface LiveOptions {
  /** The delay after the last edit before a write into the working copy. */
  debounceMs?: number;
  /** The maximum time between two writes while users continue to type. */
  maxDebounceMs?: number;
  /** The delay before a new attempt, after a commit was not successful. */
  retryMs?: number;
  /** The time between two fetches of each repo with an open document, for pushes from other Git clients. */
  pollMs?: number;
  limits?: Partial<LiveLimits>;
}

/** docs/design/live-editing.md, Access over the WebSocket, step 5. */
export interface LiveLimits {
  documentsPerSocket: number;
  /** On all devices of the user. */
  socketsPerUser: number;
  /** For each WebSocket, for text and cursors together, as a token bucket. */
  messagesPerMinute: number;
  /** A longer note is not live. A document above the limit accepts no more edits. */
  maxDocumentChars: number;
}

export const DEFAULT_LIVE_LIMITS: LiveLimits = {
  documentsPerSocket: 50,
  socketsPerUser: 20,
  messagesPerMinute: 3000,
  maxDocumentChars: 2 * 1024 * 1024,
};

/**
 * A stateless message to the editors of a document. `gone`: the file was renamed
 * or deleted in Git, and the document closes. `revoked`: this user has no access
 * to the document, and the connection closes. `mode`: the share is now
 * read-only, or editable again. `conflict`: the document now shows the version
 * from Git, and the live text is in a conflict copy with this file name.
 */
export type LiveNotice =
  | { event: 'gone' }
  | { event: 'revoked' }
  | { event: 'mode'; mode: ShareMode }
  | { event: 'conflict'; copy: string };

/** A conflict copy with the text of a document. `typed` is for the author. */
interface ConflictCopy {
  path: string;
  sha: string;
  text: string;
  typed: ReadonlyMap<number, number>;
}

interface OpenDocument {
  repoId: number;
  path: string;
  /** The last blob that agreed with the text of the document, and its text. */
  base: LiveBase;
  /** The number of bytes of updates from each user after the last commit, to select the author. */
  typed: Map<number, number>;
  /** There are edits after the last time that the text agreed with its base. */
  dirty: boolean;
  /** A conflict copy whose last text is not in the working copy yet. */
  copy: ConflictCopy | null;
}

/** Edits from Git that the service makes. They do not cause a commit. */
const FROM_GIT: LocalTransactionOrigin = { source: 'local', skipStoreHooks: true };

/** The close event of Hocuspocus, from @hocuspocus/common. */
const FORBIDDEN = { code: 4403, reason: 'Forbidden' };

/** If Git changes more frequently below a commit, the commit waits for the retry. */
const MAX_REBASES = 5;

/**
 * The client sees the reason. If the error of a hook has a message, Hocuspocus
 * logs it with its stack. A rejection is usual, thus it has no message.
 */
const refused = (reason: 'unauthenticated' | 'forbidden' | 'too_many_documents' | 'too_many_connections') =>
  Object.assign(new Error(), { reason });

/** Closes the connection of one document. The client sees the code and the reason. */
const closing = (code: number, reason: 'rate_limited' | 'too_large') =>
  Object.assign(new Error(reason), { code, reason });

/** This limit also applies before authentication. */
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

/**
 * The maximum number of bytes that a socket can send before the authentication
 * of its first document. The WebSocket layer keeps an incomplete message in
 * memory, up to MAX_MESSAGE_BYTES, before other code can examine it. Without
 * this limit, the sockets of one address can fill the memory of the container.
 */
const MAX_BYTES_BEFORE_LOGIN = 256 * 1024;

/** Identifies the socket of an upgrade for onAuthenticate. The service sets it and replaces a value from the client. */
const SOCKET_HEADER = 'vault-collab-socket';

export class LiveServer {
  readonly hocuspocus: Hocuspocus<LiveContext>;
  private readonly ws: ReturnType<typeof nodeAdapter>;
  private readonly backend: LiveBackend;
  private readonly open = new Map<string, OpenDocument>();
  /** The commits in progress. Thus a shutdown can wait for them. */
  private readonly storing = new Set<Promise<void>>();
  private readonly store: LiveStore;
  /** The recoveries in progress, by document. Thus a recovery never runs two times. */
  private readonly recovering = new Map<string, Promise<void>>();
  private readonly poll: NodeJS.Timeout;
  /**
   * Set when close() starts. Documents then do not follow Git, because the last
   * commits of the service also change the head.
   */
  private stopping = false;
  /** Set after close() committed all the edits. The code must then not use Git or the database. */
  private closed = false;
  /** Sockets without a login, by SOCKET_HEADER. The function removes the limit on the bytes that they can send. */
  private readonly beforeLogin = new Map<string, () => void>();
  /**
   * WebSockets with a login, by SOCKET_HEADER. A document counts from its login,
   * not from the end of its load. If not, many concurrent documents can pass the
   * limit.
   */
  private readonly sockets = new Map<string, { userId: number; documents: Set<string> }>();

  /** `sockets` are the WebSockets with an open document. */
  stats(): { documents: number; sockets: number } {
    return { documents: this.hocuspocus.getDocumentsCount(), sockets: this.sockets.size };
  }

  constructor(db: Db, backend: LiveBackend, options: LiveOptions = {}) {
    this.backend = backend;
    this.store = new LiveStore(db);
    const retryMs = options.retryMs ?? 30_000;
    const limits = { ...DEFAULT_LIVE_LIMITS, ...options.limits };
    const messages = new RateLimiter(limits.messagesPerMinute);
    this.hocuspocus = new Hocuspocus<LiveContext>({
      name: 'vault-collab',
      quiet: true,
      debounce: options.debounceMs ?? 2_000,
      maxDebounce: options.maxDebounceMs ?? 10_000,
      authenticationTimeout: 10_000,
      // Data that a socket sends for documents that are not open waits in
      // memory, also before the login. With the default of Hocuspocus and the
      // maximum number of sockets for one address, this is more than the memory
      // of the container.
      //
      // A device sends a sync step and its cursor immediately after the token
      // of each document. After a new connection, it sends this for all the
      // open notes at the same time. Above one of the two limits, the full
      // socket closes. Thus the count permits more documents than the maximum
      // for one socket.
      maxUnauthenticatedQueueSize: 128 * 1024,
      maxUnauthenticatedQueueMessages: limits.documentsPerSocket * 5,

      // docs/design/live-editing.md, Access over the WebSocket. Each document
      // that a connection opens has its own authentication.
      onAuthenticate: async ({ token, documentName, connectionConfig, requestHeaders }): Promise<LiveContext> => {
        const session = sessionUser(db, token);
        if (!session) throw refused('unauthenticated');
        const granted = backend.access(session.user.id, documentName);
        if (!granted) throw refused('forbidden');
        const socketId = requestHeaders.get(SOCKET_HEADER) ?? '';
        const socket = this.sockets.get(socketId);
        if (socket && !socket.documents.has(documentName) && socket.documents.size >= limits.documentsPerSocket) {
          throw refused('too_many_documents');
        }
        const userSockets = [...this.sockets.values()].filter((s) => s.userId === session.user.id).length;
        if (!socket && userSockets >= limits.socketsPerUser) throw refused('too_many_connections');
        if (granted.mode === 'ro') connectionConfig.readOnly = true;
        if (socket) socket.documents.add(documentName);
        else this.sockets.set(socketId, { userId: session.user.id, documents: new Set([documentName]) });
        this.beforeLogin.get(socketId)?.();
        return {
          userId: session.user.id,
          username: session.user.username,
          sessionHash: session.sessionHash,
          ...granted,
        };
      },

      onDisconnect: async ({ requestHeaders, documentName }) => this.forgetDocument(requestHeaders, documentName),

      beforeHandleMessage: async ({ socketId, document }) => {
        if (messages.take(socketId) > 0) throw closing(4429, 'rate_limited');
        if (document.getText(LIVE_TEXT).length > limits.maxDocumentChars) throw closing(4413, 'too_large');
      },

      // If a crash left data of the document, the service first saves that data
      // to Git.
      onLoadDocument: async ({ documentName, document, context, requestHeaders }) => {
        const { repoId, path } = context as LiveContext;
        let base: LiveBase;
        try {
          await this.recoverOne(documentName);
          base = await backend.load(repoId, path);
          if (base.text.length > limits.maxDocumentChars) throw closing(4413, 'too_large');
        } catch (e) {
          // This document never opens. Thus there is no disconnect event for it.
          this.forgetDocument(requestHeaders, documentName);
          throw e;
        }
        document.getText(LIVE_TEXT).insert(0, base.text);
        const doc: OpenDocument = { repoId, path, base, typed: new Map(), dirty: false, copy: null };
        this.open.set(documentName, doc);
        this.store.snapshot(documentName, base, document, doc.typed);
        return document;
      },

      onChange: async ({ documentName, context, connection, update }) => {
        const doc = this.open.get(documentName);
        if (!doc) return;
        const userId = connection ? (context as Partial<LiveContext>).userId : undefined;
        // The service also keeps its own updates from Git. Thus it can apply all
        // of them again in sequence after a crash. Hocuspocus does not wait for
        // this hook. Thus an error here ends the process. The edit is in the
        // document, and goes to Git with the next commit.
        try {
          this.store.append(documentName, userId ?? null, update);
        } catch (e) {
          console.error(`live document ${documentName}: could not keep an update for recovery after a crash:`, e);
        }
        if (userId === undefined) return;
        doc.typed.set(userId, (doc.typed.get(userId) ?? 0) + update.byteLength);
        doc.dirty = true;
      },

      // This runs after a pause, at intervals of maxDebounce while users type,
      // and when the last editor leaves (the debounced store of Hocuspocus).
      onStoreDocument: async (payload) => {
        const run = this.commit(payload.documentName, payload.document);
        this.storing.add(run);
        try {
          await run;
        } catch (e) {
          // Hocuspocus keeps the document in memory.
          setTimeout(() => this.hocuspocus.storeDocumentHooks(payload.document, payload, true), retryMs).unref();
          throw e;
        } finally {
          this.storing.delete(run);
        }
      },

      afterUnloadDocument: async ({ documentName }) => {
        const doc = this.open.get(documentName);
        this.open.delete(documentName);
        // If there was no commit, the next start recovers the kept state. This
        // also applies to the data that close() leaves. At this time, the
        // database can be closed.
        if (!doc || doc.dirty || this.closed) return;
        // Hocuspocus also does not wait for this hook. The next recovery compares the data that stays with Git.
        try {
          this.store.clear(documentName);
        } catch (e) {
          console.error(`live document ${documentName}: could not clear its kept state:`, e);
        }
      },
    });

    // docs/design/live-editing.md, Git moved meanwhile. The service also
    // fetches repos with open documents at regular intervals. Thus a push from
    // a different client also shows.
    backend.onHeadChange((repoId) => void this.followGit(repoId));
    // docs/design/live-editing.md, Access over the WebSocket, step 4.
    backend.onAccessChange(() => this.recheck(db));
    this.poll = setInterval(() => {
      for (const repoId of new Set([...this.open.values()].map((d) => d.repoId))) {
        backend.refresh(repoId).catch(() => {});
      }
      // The kept state of documents that are not open, after a recovery that was not successful.
      try {
        for (const id of this.store.kept()) {
          if (!this.open.has(id) && !this.hocuspocus.loadingDocuments.has(id)) {
            this.recoverOne(id).catch((e: unknown) =>
              console.error(`live document ${id}: the recovery was not successful:`, e),
            );
          }
        }
      } catch (e) {
        console.error('could not look for live documents to recover:', e);
      }
    }, options.pollMs ?? 15_000);
    this.poll.unref();

    const connections = new WeakMap<object, ReturnType<Hocuspocus<LiveContext>['handleConnection']>>();
    this.ws = nodeAdapter({
      serverOptions: { maxPayload: MAX_MESSAGE_BYTES },
      hooks: {
        open: (peer) => {
          const socket = peer.websocket as unknown as WebSocketLike & { on?(event: 'pong', fn: () => void): void };
          const connection = this.hocuspocus.handleConnection(socket, peer.request as Request);
          connections.set(peer, connection);
          // Thus a client that sends nothing but is connected does not get a timeout.
          socket.on?.('pong', () => connection.touch());
        },
        message: (peer, message) => connections.get(peer)?.handleMessage(message.uint8Array()),
        close: (peer, event) =>
          connections.get(peer)?.handleClose({ code: event.code ?? 1000, reason: event.reason ?? '' }),
        error: (peer, error) => console.error(`live connection ${peer.id}:`, error),
      },
    });
  }

  /**
   * If Git changed at the same time, the change from the base to the new blob goes
   * into the document as a separate edit. All the editors see this edit. Then the
   * service tries the commit again.
   */
  private async commit(documentName: string, document: Document): Promise<void> {
    const doc = this.open.get(documentName);
    if (!doc) return;
    await this.finishCopy(doc);
    for (let attempt = 0; attempt <= MAX_REBASES; attempt++) {
      const text = document.getText(LIVE_TEXT).toString();
      if (text === doc.base.text) {
        doc.typed.clear();
        doc.dirty = false;
        this.store.snapshot(documentName, doc.base, document, doc.typed);
        return;
      }
      const typed = new Map(doc.typed);
      if (typed.size === 0) return;
      try {
        const sha = await this.backend.commit(doc.repoId, doc.path, doc.base.sha, text, typed);
        doc.base = { sha, text };
        for (const [id, n] of typed) {
          const left = (doc.typed.get(id) ?? 0) - n;
          if (left > 0) doc.typed.set(id, left);
          else doc.typed.delete(id);
        }
        doc.dirty = document.getText(LIVE_TEXT).toString() !== text;
        this.store.snapshot(documentName, doc.base, document, doc.typed);
        return;
      } catch (e) {
        if (!(e instanceof ConflictError)) throw e;
        await this.takeFromGit(documentName, document, doc, await this.backend.load(doc.repoId, doc.path));
      }
    }
    throw new Error(`live document ${doc.repoId}:${doc.path} changed in Git at each attempt`);
  }

  /** Applies the access rules again to all the open connections. */
  private recheck(db: Db): void {
    if (this.closed) return;
    for (const document of this.hocuspocus.documents.values()) {
      for (const connection of [...document.connections.keys()]) {
        const context = connection.context as LiveContext;
        const grant = sessionActive(db, context.sessionHash)
          ? this.backend.access(context.userId, document.name)
          : null;
        if (!grant) {
          connection.sendStateless(JSON.stringify({ event: 'revoked' } satisfies LiveNotice));
          connection.close(FORBIDDEN);
        } else if (grant.mode !== context.mode) {
          context.mode = grant.mode;
          connection.readOnly = grant.mode === 'ro';
          connection.sendStateless(JSON.stringify({ event: 'mode', mode: grant.mode } satisfies LiveNotice));
        }
      }
    }
  }

  private async followGit(repoId: number): Promise<void> {
    for (const [name, doc] of this.open) {
      // A commit with an older base finds the change in Git, and then uses the new base.
      if (this.stopping) return;
      const document = this.hocuspocus.documents.get(name);
      if (doc.repoId !== repoId || !document) continue;
      try {
        // This runs after a commit of this document that is in progress, because that commit changes the base.
        await document.saveMutex.runExclusive(async () => {
          const remote = await this.backend.load(doc.repoId, doc.path);
          if (remote.sha === doc.base.sha) return;
          const unsaved = document.getText(LIVE_TEXT).toString() !== doc.base.text;
          if (remote.sha === null && !unsaved) {
            // Renamed or deleted in Git.
            document.broadcastStateless(JSON.stringify({ event: 'gone' } satisfies LiveNotice));
            this.hocuspocus.closeConnections(name);
            return;
          }
          // If there are live edits without a commit, they have priority over a deletion, as in Sync now.
          await this.takeFromGit(name, document, doc, remote);
        });
        // If the last editor left during this work, Hocuspocus did not close the document.
        if (!doc.dirty && !doc.copy) await this.hocuspocus.unloadDocument(document);
      } catch (e) {
        console.error(`live document ${doc.repoId}:${doc.path}: could not follow Git:`, e);
      }
    }
  }

  /**
   * Keeps all the live edits. If the two sides changed the same lines, the
   * version from Git stays in the note, and the live text becomes a conflict
   * copy, as in a sync (docs/design/sync.md, Conflict handling).
   */
  private async takeFromGit(
    documentName: string,
    document: Document,
    doc: OpenDocument,
    remote: LiveBase,
  ): Promise<void> {
    if (remote.sha === null) {
      // The edit has priority over the deletion, as in Sync now.
      doc.base = remote;
      this.store.rebase(documentName, remote);
      return;
    }
    const ytext = document.getText(LIVE_TEXT);
    const show = (text: string) =>
      document.transact(() => {
        for (const e of textEdits(ytext.toString(), text)) {
          if (e.remove > 0) ytext.delete(e.index, e.remove);
          if (e.insert !== '') ytext.insert(e.index, e.insert);
        }
      }, FROM_GIT);
    const current = ytext.toString();
    const merged = mergeClean(doc.base.text, current, remote.text);
    if (merged !== null) show(merged);
    else {
      // The copy comes first. After an error, the text is still in the document.
      const copy = await this.writeCopy(doc.repoId, doc.path, current, new Map(doc.typed));
      // The users can type during the write.
      const last = ytext.toString();
      if (last !== current) doc.copy = { ...copy, text: last };
      show(remote.text);
      const name = copy.path.slice(copy.path.lastIndexOf('/') + 1);
      document.broadcastStateless(JSON.stringify({ event: 'conflict', copy: name } satisfies LiveNotice));
    }
    doc.base = remote;
    this.store.rebase(documentName, remote);
    await this.finishCopy(doc);
  }

  /** The name contains the user who typed the most. */
  private async writeCopy(
    repoId: number,
    path: string,
    text: string,
    typed: ReadonlyMap<number, number>,
  ): Promise<ConflictCopy> {
    const most = [...typed].sort((a, b) => b[1] - a[1])[0]?.[0];
    const who = (most !== undefined && this.backend.username(most)) || 'live';
    for (let attempt = 0; ; attempt++) {
      const copy = conflictPath(path, who, new Date(), attempt);
      try {
        return { path: copy, sha: await this.backend.commit(repoId, copy, null, text, typed), text, typed };
      } catch (e) {
        if (!(e instanceof ConflictError) || attempt >= 20) throw e;
      }
    }
  }

  /** After an error, the next write of the document tries again. */
  private async finishCopy(doc: OpenDocument): Promise<void> {
    const copy = doc.copy;
    if (!copy) return;
    try {
      await this.backend.commit(doc.repoId, copy.path, copy.sha, copy.text, copy.typed);
    } catch (e) {
      if (!(e instanceof ConflictError)) throw e;
      // A user changed or deleted the copy at the same time.
      await this.writeCopy(doc.repoId, doc.path, copy.text, copy.typed);
    }
    doc.copy = null;
  }

  /**
   * Saves the data that a crash left to Git. If the base is still the blob at the
   * head, the service commits the text to the file. If not, it writes a conflict
   * copy adjacent to the file.
   */
  async recover(): Promise<void> {
    for (const id of this.store.kept()) {
      await this.recoverOne(id).catch((e: unknown) =>
        console.error(`live document ${id}: the recovery was not successful:`, e),
      );
    }
  }

  private recoverOne(documentId: string): Promise<void> {
    const running = this.recovering.get(documentId);
    if (running) return running;
    const run = this.saveKept(documentId).finally(() => this.recovering.delete(documentId));
    this.recovering.set(documentId, run);
    return run;
  }

  private async saveKept(documentId: string): Promise<void> {
    const kept = this.store.read(documentId);
    const file = this.backend.locate(documentId);
    if (!kept || !file) return this.store.clear(documentId);
    const typed = new Map(kept.typed);
    if (kept.text !== kept.base.text && typed.size > 0) {
      const head = await this.backend.load(file.repoId, file.path);
      if (head.sha === kept.base.sha) {
        await this.backend.commit(file.repoId, file.path, head.sha, kept.text, typed);
      } else if (head.text !== kept.text) {
        await this.writeCopy(file.repoId, file.path, kept.text, typed);
      }
    }
    this.store.clear(documentId);
  }

  readonly upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const id = randomUUID();
    req.headers[SOCKET_HEADER] = id;
    this.ws
      .handleUpgrade(req, socket, head)
      .then(() => this.limitUntilLogin(id, socket))
      .catch((e: unknown) => {
        console.error('live upgrade error:', e);
        socket.destroy();
      });
  };

  private forgetDocument(requestHeaders: Headers, documentName: string): void {
    const socketId = requestHeaders.get(SOCKET_HEADER) ?? '';
    const socket = this.sockets.get(socketId);
    socket?.documents.delete(documentName);
    if (socket?.documents.size === 0) this.sockets.delete(socketId);
  }

  private limitUntilLogin(id: string, socket: Duplex): void {
    if (socket.destroyed) return;
    let received = 0;
    const count = (data: Buffer) => {
      received += data.byteLength;
      if (received > MAX_BYTES_BEFORE_LOGIN) socket.destroy();
    };
    const lift = () => {
      socket.off('data', count);
      this.beforeLogin.delete(id);
    };
    this.beforeLogin.set(id, lift);
    socket.on('data', count);
    socket.once('close', () => {
      lift();
      this.sockets.delete(id);
    });
  }

  /** Only for /live. main.ts also routes /events. */
  attach(server: UpgradeSource): void {
    routeUpgrades(server, { [LIVE_PATH]: this.upgrade });
  }

  /** For the shutdown: commit all the documents with edits, then close all the connections. */
  async close(): Promise<void> {
    clearInterval(this.poll);
    if (this.closed) return;
    this.stopping = true;
    for (const document of this.hocuspocus.documents.values()) {
      const pending = this.hocuspocus.debouncer.executeNow(`onStoreDocument-${document.name}`);
      if (pending) this.storing.add(Promise.resolve(pending).then(() => {}));
    }
    await Promise.allSettled([...this.storing]);
    this.closed = true;
    this.hocuspocus.closeConnections();
    this.ws.closeAll(1001, 'the service stops');
  }
}
