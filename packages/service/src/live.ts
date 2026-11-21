import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { type Document, Hocuspocus, type LocalTransactionOrigin, type WebSocketLike } from '@hocuspocus/server';
import { LIVE_PATH, LIVE_TEXT, rebaseText, type ShareMode, textEdits } from '@vault-colab/shared';
import nodeAdapter from 'crossws/adapters/node';
import type { Db } from './db.ts';
import { ConflictError } from './git/commit.ts';
import { sessionUser } from './session.ts';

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
  /** The file's text and blob sha at the branch head; empty text and a null sha when it is missing. */
  load(repoId: number, path: string): Promise<{ text: string; sha: string | null }>;
  /**
   * Commit `text` as the file through the usual commit path, expecting the blob
   * `base` at the head (null: the file must not exist). `authors` are user ids,
   * the main author first. Throws ConflictError when the file moved on; answers
   * the new blob sha.
   */
  commit(repoId: number, path: string, base: string | null, text: string, authors: number[]): Promise<string>;
}

export interface LiveOptions {
  /** Commit this long after the last edit (design doc: 10 seconds). */
  debounceMs?: number;
  /** At most this long between commits while typing goes on (design doc: 60 seconds). */
  maxDebounceMs?: number;
  /** Try a failed commit again after this long. */
  retryMs?: number;
}

/** An open document's link to Git. */
interface OpenDocument {
  repoId: number;
  path: string;
  /** The blob the document's text was last in step with, and its text. */
  base: { sha: string | null; text: string };
  /** Bytes of updates per user since the last commit, to pick the author. */
  typed: Map<number, number>;
}

/** Edits the service makes itself, from Git: they need no commit of their own. */
const FROM_GIT: LocalTransactionOrigin = { source: 'local', skipStoreHooks: true };

/** Times a commit is tried again after Git moved under it, before it waits for the retry. */
const MAX_REBASES = 5;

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
  private readonly backend: LiveBackend;
  private readonly open = new Map<string, OpenDocument>();
  /** Commits under way, so shutdown can wait for them. */
  private readonly storing = new Set<Promise<void>>();

  constructor(db: Db, backend: LiveBackend, options: LiveOptions = {}) {
    this.backend = backend;
    const retryMs = options.retryMs ?? 30_000;
    this.hocuspocus = new Hocuspocus<LiveContext>({
      name: 'vault-colab',
      quiet: true,
      debounce: options.debounceMs ?? 10_000,
      maxDebounce: options.maxDebounceMs ?? 60_000,
      // A socket that has not authenticated within this time is closed.
      authenticationTimeout: 10_000,

      // Design doc: Access over the WebSocket. Every document a connection opens
      // is authenticated on its own: the session token from Hocuspocus's first
      // message, never the URL; an id issued to this user through a mount that
      // still reaches the file; read-only for a read-only share.
      async onAuthenticate({ token, documentName, connectionConfig }): Promise<LiveContext> {
        const session = sessionUser(db, token);
        if (!session) throw refused('unauthenticated');
        const granted = backend.access(session.user.id, documentName);
        if (!granted) throw refused('forbidden');
        if (granted.mode === 'ro') connectionConfig.readOnly = true;
        return {
          userId: session.user.id,
          username: session.user.username,
          sessionHash: session.sessionHash,
          ...granted,
        };
      },

      // Load: the file's blob at the head, noted as the document's base.
      onLoadDocument: async ({ documentName, document, context }) => {
        const { repoId, path } = context as LiveContext;
        const base = await backend.load(repoId, path);
        document.getText(LIVE_TEXT).insert(0, base.text);
        this.open.set(documentName, { repoId, path, base, typed: new Map() });
        return document;
      },

      onChange: async ({ documentName, context, connection, update }) => {
        const doc = this.open.get(documentName);
        const userId = (context as Partial<LiveContext>).userId;
        if (!doc || !connection || userId === undefined) return;
        doc.typed.set(userId, (doc.typed.get(userId) ?? 0) + update.byteLength);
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
        this.open.delete(documentName);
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
        return;
      }
      const typed = new Map(doc.typed);
      // The one who typed most is the author; the others are co-authors.
      const authors = [...typed].sort((a, b) => b[1] - a[1]).map(([id]) => id);
      if (authors.length === 0) return;
      try {
        const sha = await this.backend.commit(doc.repoId, doc.path, doc.base.sha, text, authors);
        doc.base = { sha, text };
        for (const [id, n] of typed) {
          const left = (doc.typed.get(id) ?? 0) - n;
          if (left > 0) doc.typed.set(id, left);
          else doc.typed.delete(id);
        }
        return;
      } catch (e) {
        if (!(e instanceof ConflictError)) throw e;
        this.takeFromGit(document, doc, await this.backend.load(doc.repoId, doc.path));
      }
    }
    throw new Error(`live document ${doc.repoId}:${doc.path} kept changing in Git`);
  }

  /** Bring a newer blob of the file into the open document, keeping every live edit. */
  private takeFromGit(document: Document, doc: OpenDocument, remote: { text: string; sha: string | null }): void {
    if (remote.sha === null) {
      // Deleted in Git: the edit wins over the delete, as in Sync now.
      doc.base = remote;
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

  /** For shutdown: commit every document with pending edits, then close every connection. */
  async close(): Promise<void> {
    for (const document of this.hocuspocus.documents.values()) {
      const pending = this.hocuspocus.debouncer.executeNow(`onStoreDocument-${document.name}`);
      if (pending) this.storing.add(Promise.resolve(pending).then(() => {}));
    }
    await Promise.allSettled([...this.storing]);
    this.hocuspocus.closeConnections();
    this.ws.closeAll(1001, 'service stopping');
  }
}
