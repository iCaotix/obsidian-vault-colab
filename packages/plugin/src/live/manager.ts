import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { LIVE_PATH, LIVE_TEXT, type LiveResponse, type ShareMode } from '@vault-collab/shared';
import type { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

// Live co-editing on the device (docs/design/live-editing.md): one WebSocket to
// the service, and one Hocuspocus provider for each note.
//
// The code never uses a Yjs document again on a new connection. When the
// service starts again, or unloads a note that all users closed, it makes the
// document of the note from Git again. That document has new Yjs item ids. If
// an old document syncs into it, the text of the note is there two times. Thus
// a lost connection ends all the live notes, and a new binding starts from a
// new document.

/** After `offline`, the editors of the note try again. */
export type EndReason = 'gone' | 'revoked' | 'offline' | 'closed';

export interface LiveUser {
  name: string;
  /** Hex. colorLight is for the selection. */
  color: string;
  colorLight?: string;
}

/** All the editors that show the note share it. */
export class LiveNote {
  readonly id: string;
  readonly path: string;
  readonly ydoc = new Y.Doc();
  readonly text: Y.Text = this.ydoc.getText(LIVE_TEXT);
  readonly undoManager = new Y.UndoManager(this.text);
  readonly provider: HocuspocusProvider;
  mode: ShareMode;
  ended: EndReason | null = null;
  /**
   * The text when the service last had all the changes of this device. It is the
   * base for the text that the user types without a connection.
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

  /** `listener` also runs when a user joins, leaves or moves their cursor. */
  onChange(listener: (note: LiveNote) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  changed(): void {
    for (const listener of [...this.listeners]) listener(this);
  }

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
  /** The base URL. The WebSocket is at its /live path. */
  serviceUrl: () => string;
  token: () => string | null;
  user: () => LiveUser;
  live: (mountId: number, path: string) => Promise<LiveResponse>;
  ended?: (note: LiveNote, reason: EndReason) => void;
  /** Runs when the mode of a note changes, or the group of people in it. */
  changed?: (note: LiveNote) => void;
}

/** After this time, a note that does not sync is offline. */
const SYNC_TIMEOUT_MS = 15_000;

export class LiveManager {
  private readonly opts: LiveManagerOptions;
  private socket: HocuspocusProviderWebsocket | null = null;
  /** By document id. `holders` is the number of editors that use the note. */
  private readonly notes = new Map<string, { note: Promise<LiveNote>; holders: number }>();
  /** The connected notes, by document id. */
  private readonly ready = new Map<string, LiveNote>();

  constructor(opts: LiveManagerOptions) {
    this.opts = opts;
  }

  /** All the editors that ask get the same note. Throws when the note cannot be live now. */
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

  /** For an editor that waits for a new binding. */
  onWake(listener: () => void): () => void {
    this.waiting.add(listener);
    return () => this.waiting.delete(listener);
  }

  /**
   * The app is in the foreground again, or the network is back. After a long time
   * in the background, the WebSocket can be lost and give no signal, for example
   * on a phone. `reconnect` closes it. Thus all the live notes end, and their
   * editors bind again to new documents, without a wait for their next retry.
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
    // This runs after the notes end. Thus their editors are also in the group that waits.
    queueMicrotask(() => {
      for (const listener of [...this.waiting]) listener();
    });
  }

  find(path: string): LiveNote | null {
    for (const note of this.ready.values()) if (note.path === path && !note.ended) return note;
    return null;
  }

  /** The last editor closes the note. */
  release(note: LiveNote): void {
    const held = this.notes.get(note.id);
    if (!held) return;
    if (--held.holders > 0) return;
    this.end(note, 'closed');
  }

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
    // An old document must not connect again (see the top of this file).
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
              // The document contains only the text of the service. The provider confirms this later.
              n.synced = n.text.toString();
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
      // The provider counts an edit in its own listener for `update`, which is
      // before this one. `afterTransaction` comes before `update`. There, an edit
      // that the service does not have counts as confirmed.
      note.ydoc.on('update', track);
      note.provider.on('unsyncedChanges', track);
      note.awareness.setLocalStateField('user', this.opts.user());
      note.onChange((n) => this.opts.changed?.(n));
      note.provider.attach();
    });
  }

  /** The stateless messages of the service (LiveNotice in the service). */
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
