import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { type Document, Hocuspocus, type LocalTransactionOrigin, type WebSocketLike } from '@hocuspocus/server';
import { conflictPath, LIVE_PATH, LIVE_TEXT, rebaseText, type ShareMode, textEdits } from '@vault-colab/shared';
import nodeAdapter from 'crossws/adapters/node';
import type { Db } from './db.ts';
import { ConflictError } from './git/commit.ts';
import { RateLimiter } from './ratelimit.ts';
import { sessionActive, sessionUser } from './session.ts';
import { type LiveBase, LiveStore } from './store/live.ts';
import { routeUpgrades, type UpgradeSource } from './upgrades.ts';

// Live co-editing (design doc: Live co-editing): Hocuspocus serves Yjs
// documents over a WebSocket at /live, on the service's own port. Hono's
// node-server answers HTTP; this module takes the server's upgrade requests,
// through crossws's Node adapter, which Hocuspocus itself is built on. Git
// stays the source of truth: a document is built from the file at the head,
// and its text is committed back after a pause.

/** A user's access to a live document now. */
export interface LiveGrant {
  repoId: number;
  /** Repo path of the document's file. */
  path: string;
  mode: ShareMode;
}

/** What a live connection knows about its user and document, set when it authenticates. */
export interface LiveContext extends LiveGrant {
  userId: number;
  username: string;
  sessionHash: string;
}

/** The service's side of live documents: access rules, reading and committing files (createApp). */
export interface LiveBackend {
  access(userId: number, documentId: string): LiveGrant | null;
  /** The file behind a document id, or null when the id is unknown. */
  locate(documentId: string): { repoId: number; path: string } | null;
  username(userId: number): string | null;
  /** Called whenever a fetch or a commit moves a repo's head; the listener must not wait for the repo. */
  onHeadChange(listener: (repoId: number) => void): void;
  /** Called after any change that may take access away: shares, owners, accounts, sessions, mounts. */
  onAccessChange(listener: () => void): void;
  /** Fetch the repo, at most once per fetch interval; a new head reaches onHeadChange. */
  refresh(repoId: number): Promise<void>;
  /** The file's text and blob sha at the branch head; empty text and a null sha when it is missing. */
  load(repoId: number, path: string): Promise<{ text: string; sha: string | null }>;
  /**
   * Write `text` as the file into the working copy, expecting the blob `base`
   * there (null: the file must not exist). `typed` is the bytes each user typed
   * since the last write, for the save's authors. Throws ConflictError when the
   * file moved on; answers the new blob sha.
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
  /** Write into the working copy this long after the last edit (design doc: 2 seconds). */
  debounceMs?: number;
  /** At most this long between writes while typing goes on (design doc: 10 seconds). */
  maxDebounceMs?: number;
  /** Try a failed commit again after this long. */
  retryMs?: number;
  /** Fetch every repo with an open document this often, for pushes from other Git clients. */
  pollMs?: number;
  limits?: Partial<LiveLimits>;
}

/** Design doc: Access over the WebSocket, step 5. */
export interface LiveLimits {
  /** Documents one WebSocket may have open. */
  documentsPerSocket: number;
  /** WebSockets one user may have open, across devices. */
  socketsPerUser: number;
  /** Messages per WebSocket and minute, typing and cursors together, as a token bucket. */
  messagesPerMinute: number;
  /** Characters of one live note; a longer note is not live, and a document past it takes no more edits. */
  maxDocumentChars: number;
}

export const DEFAULT_LIVE_LIMITS: LiveLimits = {
  documentsPerSocket: 50,
  socketsPerUser: 20,
  messagesPerMinute: 3000,
  maxDocumentChars: 2 * 1024 * 1024,
};

/**
 * A stateless message to a document's editors. `gone`: the file was renamed
 * or deleted in Git, and the document closes. `revoked`: this user lost access
 * to it, and the connection closes. `mode`: the share became read-only, or
 * editable again.
 */
export type LiveNotice = { event: 'gone' } | { event: 'revoked' } | { event: 'mode'; mode: ShareMode };

/** An open document's link to Git. */
interface OpenDocument {
  repoId: number;
  path: string;
  /** The blob the document's text was last in step with, and its text. */
  base: LiveBase;
  /** Bytes of updates per user since the last commit, to pick the author. */
  typed: Map<number, number>;
  /** Edits arrived since the text last matched its base. */
  dirty: boolean;
}

/** Edits the service makes itself, from Git: they need no commit of their own. */
const FROM_GIT: LocalTransactionOrigin = { source: 'local', skipStoreHooks: true };

/** Hocuspocus's Forbidden close event, from @hocuspocus/common. */
const FORBIDDEN = { code: 4403, reason: 'Forbidden' };

/** Times a commit is tried again after Git moved under it, before it waits for the retry. */
const MAX_REBASES = 5;

/**
 * A refusal the client sees as its reason. Hocuspocus logs a hook's error with
 * its stack when it has a message; a refusal is routine and stays quiet.
 */
const refused = (reason: 'unauthenticated' | 'forbidden' | 'too_many_documents' | 'too_many_connections') =>
  Object.assign(new Error(), { reason });

/** Closes one document's connection, with a code and reason the client sees. */
const closing = (code: number, reason: 'rate_limited' | 'too_large') =>
  Object.assign(new Error(reason), { code, reason });

/** The largest WebSocket message; it applies before authentication, too. */
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

/**
 * Bytes a socket may send before its first document is authenticated; past
 * them it is cut off. The WebSocket layer holds an unfinished message in
 * memory, up to MAX_MESSAGE_BYTES, before anyone can look at it: without this,
 * the sockets one address may have could fill the container's memory.
 */
const MAX_BYTES_BEFORE_LOGIN = 256 * 1024;

/** Names the socket of an upgrade to onAuthenticate. Set by the service, over whatever a client sent. */
const SOCKET_HEADER = 'vault-colab-socket';

export class LiveServer {
  readonly hocuspocus: Hocuspocus<LiveContext>;
  private readonly ws: ReturnType<typeof nodeAdapter>;
  private readonly backend: LiveBackend;
  private readonly open = new Map<string, OpenDocument>();
  /** Commits under way, so shutdown can wait for them. */
  private readonly storing = new Set<Promise<void>>();
  private readonly store: LiveStore;
  /** Recoveries under way, by document, so one is never run twice. */
  private readonly recovering = new Map<string, Promise<void>>();
  private readonly poll: NodeJS.Timeout;
  /** Set when close() starts: documents no longer follow Git, which its own last commits would set off. */
  private stopping = false;
  /** Set once close() has committed what was pending: no more work that would reach Git or the database. */
  private closed = false;
  /** Sockets on which nobody has logged in yet, by SOCKET_HEADER: lifts the limit on what they may send. */
  private readonly beforeLogin = new Map<string, () => void>();
  /**
   * WebSockets someone logged in on, by SOCKET_HEADER: their user and the
   * documents they have open or are opening, for the limits. A document counts
   * from its login, not from when it has loaded: many at once would all pass.
   */
  private readonly sockets = new Map<string, { userId: number; documents: Set<string> }>();

  /** For the admin page's status: documents loaded, and WebSockets with a document open. */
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
      name: 'vault-colab',
      quiet: true,
      debounce: options.debounceMs ?? 2_000,
      maxDebounce: options.maxDebounceMs ?? 10_000,
      // A socket that has not authenticated within this time is closed.
      authenticationTimeout: 10_000,
      // What a socket sends for documents that are not open yet waits in
      // memory, before login too. Hocuspocus allows 5 MiB of it per socket;
      // with the sockets one address may have, that is more than the
      // container's memory. A device sends little: a sync step and its cursor
      // right behind each document's token, for every open note at once after
      // a reconnect. Past either limit the whole socket closes, so the count
      // leaves room for more documents than a socket may keep.
      maxUnauthenticatedQueueSize: 128 * 1024,
      maxUnauthenticatedQueueMessages: limits.documentsPerSocket * 5,

      // Design doc: Access over the WebSocket. Every document a connection opens
      // is authenticated on its own: the session token from Hocuspocus's first
      // message, never the URL; an id issued to this user through a mount that
      // still reaches the file; read-only for a read-only share.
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

      // Load: the file's blob at the head, noted as the document's base. What
      // a crash left of the document is saved to Git first.
      onLoadDocument: async ({ documentName, document, context, requestHeaders }) => {
        const { repoId, path } = context as LiveContext;
        let base: LiveBase;
        try {
          await this.recoverOne(documentName);
          base = await backend.load(repoId, path);
          if (base.text.length > limits.maxDocumentChars) throw closing(4413, 'too_large');
        } catch (e) {
          // It never opens, so it never disconnects either.
          this.forgetDocument(requestHeaders, documentName);
          throw e;
        }
        document.getText(LIVE_TEXT).insert(0, base.text);
        const doc: OpenDocument = { repoId, path, base, typed: new Map(), dirty: false };
        this.open.set(documentName, doc);
        this.store.snapshot(documentName, base, document, doc.typed);
        return document;
      },

      onChange: async ({ documentName, context, connection, update }) => {
        const doc = this.open.get(documentName);
        if (!doc) return;
        const userId = connection ? (context as Partial<LiveContext>).userId : undefined;
        // Every update is kept, the service's own from Git too, so a crash can replay them in order.
        // Hocuspocus does not wait for this hook, so a throw would end the process. The edit
        // itself is in the document, and goes to Git with the next commit.
        try {
          this.store.append(documentName, userId ?? null, update);
        } catch (e) {
          console.error(`live document ${documentName}: an update was not kept for a crash:`, e);
        }
        if (userId === undefined) return;
        doc.typed.set(userId, (doc.typed.get(userId) ?? 0) + update.byteLength);
        doc.dirty = true;
      },

      // After a pause, at most every maxDebounce while typing goes on, and when
      // the last editor leaves (Hocuspocus's debounced store).
      onStoreDocument: async (payload) => {
        const run = this.commit(payload.documentName, payload.document);
        this.storing.add(run);
        try {
          await run;
        } catch (e) {
          // Hocuspocus keeps the document in memory; try again later.
          setTimeout(() => this.hocuspocus.storeDocumentHooks(payload.document, payload, true), retryMs).unref();
          throw e;
        } finally {
          this.storing.delete(run);
        }
      },

      afterUnloadDocument: async ({ documentName }) => {
        const doc = this.open.get(documentName);
        this.open.delete(documentName);
        // Committed: nothing left to keep. Otherwise the kept state is recovered at the next start,
        // as is what close() leaves: the database may be closed by now, and there is nothing to save in it.
        if (!doc || doc.dirty || this.closed) return;
        // Not waited for either. What stays is compared with Git by the next recovery.
        try {
          this.store.clear(documentName);
        } catch (e) {
          console.error(`live document ${documentName}: its kept state was not cleared:`, e);
        }
      },
    });

    // Design doc: Git moved meanwhile. A new head from any fetch or commit is
    // checked against every open document of the repo, and repos with open
    // documents are fetched regularly, so a push from another client shows too.
    backend.onHeadChange((repoId) => void this.followGit(repoId));
    // Access over the WebSocket, step 4: changes act on open connections at once.
    backend.onAccessChange(() => this.recheck(db));
    this.poll = setInterval(() => {
      for (const repoId of new Set([...this.open.values()].map((d) => d.repoId))) {
        backend.refresh(repoId).catch(() => {});
      }
      // Kept state of documents that are not open: a recovery that failed before.
      try {
        for (const id of this.store.kept()) {
          if (!this.open.has(id) && !this.hocuspocus.loadingDocuments.has(id)) {
            this.recoverOne(id).catch((e: unknown) => console.error(`live document ${id}: recovery failed:`, e));
          }
        }
      } catch (e) {
        console.error('looking for live documents to recover failed:', e);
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

  /**
   * Commit the document's text if it differs from its base. When Git moved
   * meanwhile, the change from the base to the new blob goes into the document
   * as an edit of its own, which every editor sees, and the commit is tried again.
   */
  private async commit(documentName: string, document: Document): Promise<void> {
    const doc = this.open.get(documentName);
    if (!doc) return;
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
        // Edits that came in while the commit ran stay for the next one.
        doc.dirty = document.getText(LIVE_TEXT).toString() !== text;
        this.store.snapshot(documentName, doc.base, document, doc.typed);
        return;
      } catch (e) {
        if (!(e instanceof ConflictError)) throw e;
        this.takeFromGit(documentName, document, doc, await this.backend.load(doc.repoId, doc.path));
      }
    }
    throw new Error(`live document ${doc.repoId}:${doc.path} kept changing in Git`);
  }

  /**
   * Run the access rules again for every open connection: one whose session
   * ended or whose user lost the document is closed, and one whose share
   * became read-only turns read-only, or editable again.
   */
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

  /** After the repo's head moved: bring each open document of it up to date with Git. */
  private async followGit(repoId: number): Promise<void> {
    for (const [name, doc] of this.open) {
      // A commit on an older base finds out by itself that Git moved, and is rebased.
      if (this.stopping) return;
      const document = this.hocuspocus.documents.get(name);
      if (doc.repoId !== repoId || !document) continue;
      try {
        // After any commit of this document under way, which moves its base.
        await document.saveMutex.runExclusive(async () => {
          const remote = await this.backend.load(doc.repoId, doc.path);
          if (remote.sha === doc.base.sha) return;
          const unsaved = document.getText(LIVE_TEXT).toString() !== doc.base.text;
          if (remote.sha === null && !unsaved) {
            // Renamed or deleted in Git: the editors are told, and the document closes.
            document.broadcastStateless(JSON.stringify({ event: 'gone' } satisfies LiveNotice));
            this.hocuspocus.closeConnections(name);
            return;
          }
          // With live edits not committed yet, a delete loses to them, as in Sync now.
          this.takeFromGit(name, document, doc, remote);
        });
      } catch (e) {
        console.error(`live document ${doc.repoId}:${doc.path}: following Git failed:`, e);
      }
    }
  }

  /** Bring a newer blob of the file into the open document, keeping every live edit. */
  private takeFromGit(documentName: string, document: Document, doc: OpenDocument, remote: LiveBase): void {
    if (remote.sha === null) {
      // Deleted in Git: the edit wins over the delete, as in Sync now.
      doc.base = remote;
      this.store.rebase(documentName, remote);
      return;
    }
    const ytext = document.getText(LIVE_TEXT);
    const current = ytext.toString();
    const merged = rebaseText(doc.base.text, current, remote.text);
    document.transact(() => {
      for (const e of textEdits(current, merged)) {
        if (e.remove > 0) ytext.delete(e.index, e.remove);
        if (e.insert !== '') ytext.insert(e.index, e.insert);
      }
    }, FROM_GIT);
    doc.base = remote;
    this.store.rebase(documentName, remote);
  }

  /**
   * At startup, and before a document is loaded: save what a crash left of
   * each document to Git. Committed as it was when its base is still the
   * blob at the head; otherwise as a conflict copy next to the file.
   */
  async recover(): Promise<void> {
    for (const id of this.store.kept()) {
      await this.recoverOne(id).catch((e: unknown) => console.error(`live document ${id}: recovery failed:`, e));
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
    const most = [...typed].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (kept.text !== kept.base.text && most !== undefined) {
      const head = await this.backend.load(file.repoId, file.path);
      if (head.sha === kept.base.sha) {
        await this.backend.commit(file.repoId, file.path, head.sha, kept.text, typed);
      } else if (head.text !== kept.text) {
        const who = this.backend.username(most) ?? 'live';
        for (let attempt = 0; ; attempt++) {
          try {
            await this.backend.commit(
              file.repoId,
              conflictPath(file.path, who, new Date(), attempt),
              null,
              kept.text,
              typed,
            );
            break;
          } catch (e) {
            if (!(e instanceof ConflictError) || attempt >= 20) throw e;
          }
        }
      }
    }
    this.store.clear(documentId);
  }

  /** A WebSocket upgrade to /live. */
  readonly upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const id = randomUUID();
    req.headers[SOCKET_HEADER] = id;
    this.ws
      .handleUpgrade(req, socket, head)
      .then(() => this.limitUntilLogin(id, socket))
      .catch((e: unknown) => {
        console.error('live upgrade failed:', e);
        socket.destroy();
      });
  };

  /** A document is no longer open on a socket. */
  private forgetDocument(requestHeaders: Headers, documentName: string): void {
    const socketId = requestHeaders.get(SOCKET_HEADER) ?? '';
    const socket = this.sockets.get(socketId);
    socket?.documents.delete(documentName);
    if (socket?.documents.size === 0) this.sockets.delete(socketId);
  }

  /** Cut a socket off that sends more than MAX_BYTES_BEFORE_LOGIN before anyone logged in on it. */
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

  /** Take the server's WebSocket upgrades with /live only; main.ts routes /events too. */
  attach(server: UpgradeSource): void {
    routeUpgrades(server, { [LIVE_PATH]: this.upgrade });
  }

  /** For shutdown: commit every document with pending edits, then close every connection. */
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
    this.ws.closeAll(1001, 'service stopping');
  }
}
