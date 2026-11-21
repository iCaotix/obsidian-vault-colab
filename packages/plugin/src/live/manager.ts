import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { LIVE_PATH, LIVE_TEXT, type LiveResponse, type ShareMode } from '@vault-colab/shared';
import type { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

// Live co-editing on the device (design doc: Live co-editing): one WebSocket
// to the service for every live note, one Hocuspocus provider per note.
//
// A Yjs document is never reused across connections. When the service
// restarts, or unloads a note everyone left, it builds the note's document
// from Git again, with new Yjs item ids; an old document synced into it would
// put the note's text in twice. So a dropped connection ends every live note,
// and binding again starts from a fresh document.

/** Why a live note ended: its editors unbind, and try again only after `offline`. */
export type EndReason = 'gone' | 'revoked' | 'offline' | 'closed';

export interface LiveUser {
  name: string;
  /** Hex, for the cursor; colorLight is the selection's. */
  color: string;
  colorLight?: string;
}

/** One live note, shared by every editor that shows it. */
export class LiveNote {
  readonly id: string;
  readonly path: string;
  readonly ydoc = new Y.Doc();
  readonly text: Y.Text = this.ydoc.getText(LIVE_TEXT);
  /** Undo in a live note undoes only one's own edits. */
  readonly undoManager = new Y.UndoManager(this.text);
  readonly provider: HocuspocusProvider;
  mode: ShareMode;
  ended: EndReason | null = null;
  /**
   * The text when the service last had every change of this device: the base
   * to bring in what was typed after the connection dropped.
   */
  synced = '';
  private readonly listeners = new Set<(note: LiveNote) => void>();

  constructor(id: string, path: string, mode: ShareMode, provider: (note: LiveNote) => HocuspocusProvider) {
    this.id = id;
    this.path = path;
    this.mode = mode;
    this.provider = provider(this);
  }

  get awareness(): Awareness {
    return this.provider.awareness!;
  }

  /** Called when the note ends, changes mode, or someone joins, leaves or moves their cursor. */
  onChange(listener: (note: LiveNote) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  changed(): void {
    for (const listener of [...this.listeners]) listener(this);
  }

  /** The names of the others in this note now. */
  others(): string[] {
    const names: string[] = [];
    for (const [client, state] of this.awareness.getStates()) {
      const user = (state as { user?: Partial<LiveUser> }).user;
      if (client !== this.ydoc.clientID && user?.name) names.push(user.name);
    }
    return [...new Set(names)].sort();
  }
}

export interface LiveManagerOptions {
  /** The service's base URL; the WebSocket is its /live. */
  serviceUrl: () => string;
  token: () => string | null;
  user: () => LiveUser;
  /** POST /mounts/{id}/live. */
  live: (mountId: number, path: string) => Promise<LiveResponse>;
  /** Called when a note ends, with the reason, e.g. to tell the user. */
  ended?: (note: LiveNote, reason: EndReason) => void;
  /** Called when a note's mode or the people in it change. */
  changed?: (note: LiveNote) => void;
}

/** How long a note may take to connect and sync before it counts as offline. */
const SYNC_TIMEOUT_MS = 15_000;

export class LiveManager {
  private readonly opts: LiveManagerOptions;
  private socket: HocuspocusProviderWebsocket | null = null;
  /** Open notes by document id, with the number of editors that hold each. */
  private readonly notes = new Map<string, { note: Promise<LiveNote>; holders: number }>();
  /** The notes that are connected, by document id. */
  private readonly ready = new Map<string, LiveNote>();

  constructor(opts: LiveManagerOptions) {
    this.opts = opts;
  }

  /**
   * The live note for a note in a mount, connected and synced; the same one
   * for every editor that asks. Throws when it can't be live now.
   */
  async open(mountId: number, mountPath: string, vaultPath: string): Promise<LiveNote> {
    const token = this.opts.token();
    if (!token) throw new Error('not logged in');
    const { id, mode } = await this.opts.live(mountId, mountPath);
    const held = this.notes.get(id);
    if (held) {
      held.holders++;
      return held.note;
    }
    const note = this.connect(id, vaultPath, mode, token);
    this.notes.set(id, { note, holders: 1 });
    note.catch(() => this.notes.delete(id));
    return note;
  }

  private readonly waiting = new Set<() => void>();

  /** An editor waiting to bind again asks to be woken when the app or the network comes back. */
  onWake(listener: () => void): () => void {
    this.waiting.add(listener);
    return () => this.waiting.delete(listener);
  }

  /**
   * The app came back to the foreground, or the network came back. After a
   * long absence the WebSocket may be dead without knowing it, as on a phone
   * whose app was in the background: `reconnect` drops it, so every live note
   * ends and its editors bind again to fresh documents. Editors that wait to
   * bind try at once instead of at their next retry.
   */
  wake(reconnect: boolean): void {
    if (reconnect && this.socket) {
      const socket = this.socket;
      this.socket = null;
      socket.destroy();
      for (const { note } of [...this.notes.values()])
        void note.then(
          (n) => this.end(n, 'offline'),
          () => {},
        );
    }
    // After the notes ended, so their editors are among the waiting.
    queueMicrotask(() => {
      for (const listener of [...this.waiting]) listener();
    });
  }

  /** The connected live note at a vault path, if there is one. */
  find(path: string): LiveNote | null {
    for (const note of this.ready.values()) if (note.path === path && !note.ended) return note;
    return null;
  }

  /** An editor lets go of a note; the last one closes it. */
  release(note: LiveNote): void {
    const held = this.notes.get(note.id);
    if (!held) return;
    if (--held.holders > 0) return;
    this.end(note, 'closed');
  }

  /** Close every live note and the WebSocket: on logout, or when the plugin unloads. */
  closeAll(): void {
    for (const { note } of [...this.notes.values()])
      void note.then(
        (n) => this.end(n, 'closed'),
        () => {},
      );
    this.notes.clear();
    this.socket?.destroy();
    this.socket = null;
  }

  private ensureSocket(): HocuspocusProviderWebsocket {
    if (this.socket) return this.socket;
    const url = `${this.opts.serviceUrl().replace(/^http/, 'ws').replace(/\/+$/, '')}${LIVE_PATH}`;
    const socket = new HocuspocusProviderWebsocket({ url, maxAttempts: 1 });
    // No reconnects of old documents into a service that may have rebuilt
    // them: every note ends, and its editors bind again to fresh ones.
    socket.on('disconnect', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      socket.destroy();
      for (const { note } of [...this.notes.values()])
        void note.then(
          (n) => this.end(n, 'offline'),
          () => {},
        );
    });
    this.socket = socket;
    return socket;
  }

  private connect(id: string, path: string, mode: ShareMode, token: string): Promise<LiveNote> {
    const socket = this.ensureSocket();
    return new Promise<LiveNote>((resolve, reject) => {
      let settled = false;
      const fail = (why: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        note.provider.destroy();
        note.ydoc.destroy();
        reject(new Error(why));
      };
      const note: LiveNote = new LiveNote(
        id,
        path,
        mode,
        (n) =>
          new HocuspocusProvider({
            websocketProvider: socket,
            name: id,
            document: n.ydoc,
            token,
            onSynced: () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              this.ready.set(id, n);
              resolve(n);
            },
            onAuthenticationFailed: ({ reason }) => fail(reason),
            onClose: ({ event }) => (settled ? this.end(n, 'offline') : fail(event.reason || 'closed')),
            onStateless: ({ payload }) => this.notice(n, payload),
            onAwarenessChange: () => n.changed(),
          }),
      );
      const timer = setTimeout(() => fail('offline'), SYNC_TIMEOUT_MS);
      const track = () => {
        if (!note.ended && note.provider.unsyncedChanges === 0) note.synced = note.text.toString();
      };
      note.ydoc.on('afterTransaction', track);
      note.provider.on('unsyncedChanges', track);
      note.awareness.setLocalStateField('user', this.opts.user());
      note.onChange((n) => this.opts.changed?.(n));
      note.provider.attach();
    });
  }

  /** The service's stateless messages (LiveNotice in the service). */
  private notice(note: LiveNote, payload: string): void {
    let message: { event?: string; mode?: ShareMode };
    try {
      message = JSON.parse(payload) as typeof message;
    } catch {
      return;
    }
    if (message.event === 'gone') this.end(note, 'gone');
    else if (message.event === 'revoked') this.end(note, 'revoked');
    else if (message.event === 'mode' && message.mode) {
      note.mode = message.mode;
      note.changed();
    }
  }

  private end(note: LiveNote, reason: EndReason): void {
    if (note.ended) return;
    note.ended = reason;
    this.notes.delete(note.id);
    this.ready.delete(note.id);
    note.provider.destroy();
    note.changed();
    note.ydoc.destroy();
    if (reason !== 'closed') this.opts.ended?.(note, reason);
    if (this.notes.size === 0 && this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
  }
}
