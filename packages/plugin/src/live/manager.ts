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

/** A short key for a text, to compare it without a second copy of the text. */
function textKey(text: string): string {
  let [a, b] = [0xdeadbeef, 0x41c6ce57];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  return `${text.length}:${a >>> 0}:${b >>> 0}`;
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
  /** The keys of the later texts of this device, until the service has all its changes. */
  private readonly sent = new Set<string>();
  private readonly listeners = new Set<(note: LiveNote) => void>();
  private readonly waiting = new Set<() => void>();

  constructor(id: string, path: string, mode: ShareMode, provider: (note: LiveNote) => HocuspocusProvider) {
    this.id = id;
    this.path = path;
    this.mode = mode;
    this.provider = provider(this);
  }

  /** `confirmed`: the service has all the changes of this device. */
  track(confirmed: boolean): void {
    const text = this.text.toString();
    if (confirmed) {
      this.synced = text;
      this.sent.clear();
      this.stopWaiting();
    } else this.sent.add(textKey(text));
  }

  /**
   * Null when there is nothing to wait for. If not, the promise resolves when
   * the service has all the changes of this device, when the note ends, or after
   * `ms`. It gives true only if the service has the changes.
   */
  whenConfirmed(ms: number): Promise<boolean> | null {
    if (this.ended || this.synced === this.text.toString()) return null;
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiting.delete(done);
        resolve(this.sent.size === 0);
      };
      const timer = setTimeout(done, ms);
      this.waiting.add(done);
    });
  }

  stopWaiting(): void {
    for (const done of [...this.waiting]) done();
  }

  /**
   * The base for the text of this device after a lost connection. `live` is the
   * text of the new document. Possibly the service received some of the changes
   * and could not confirm them. Then `live` is an earlier text of this device,
   * and not an edit of a different user.
   */
  baseFor(live: string): string {
    return this.sent.has(textKey(live)) ? live : this.synced;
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
  /** The note now shows a different version, and the live text is in a conflict copy with the name `copy`. */
  conflict?: (note: LiveNote, copy: string) => void;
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

  /**
   * After a long time in the background, the WebSocket can be lost and give no
   * signal, for example on a phone. This closes it. Thus all the live notes end,
   * and their editors bind again to new documents.
   */
  reconnect(): void {
    if (!this.socket) return;
    this.endAll('offline');
    this.closeSocket();
  }

  private endAll(reason: EndReason): void {
    for (const { note } of [...this.notes.values()])
      void note.then(
        (n) => this.end(n, reason),
        () => {},
      );
  }

  private closeSocket(): void {
    const socket = this.socket;
    this.socket = null;
    socket?.destroy();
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
    this.endAll('closed');
    this.notes.clear();
    this.closeSocket();
  }

  private ensureSocket(): HocuspocusProviderWebsocket {
    if (this.socket) return this.socket;
    const url = `${this.opts.serviceUrl().replace(/^http/, 'ws').replace(/\/+$/, '')}${LIVE_PATH}`;
    const socket = new HocuspocusProviderWebsocket({ url, maxAttempts: 1 });
    // An old document must not connect again (see the top of this file).
    socket.on('disconnect', () => {
      if (this.socket !== socket) return;
      this.endAll('offline');
      this.closeSocket();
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
              n.track(true);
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
        if (!note.ended) note.track(note.provider.unsyncedChanges === 0);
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
    let message: { event?: string; mode?: ShareMode; copy?: string };
    try {
      message = JSON.parse(payload) as typeof message;
    } catch {
      return;
    }
    if (message.event === 'gone') this.end(note, 'gone');
    else if (message.event === 'revoked') this.end(note, 'revoked');
    else if (message.event === 'conflict' && message.copy) this.opts.conflict?.(note, message.copy);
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
    note.stopWaiting();
    note.changed();
    note.ydoc.destroy();
    if (reason !== 'closed') this.opts.ended?.(note, reason);
    if (this.notes.size === 0) this.closeSocket();
  }
}
