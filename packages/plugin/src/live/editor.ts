import { Compartment, EditorState, type Extension, Prec, Transaction } from '@codemirror/state';
import { EditorView, keymap, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { textEdits } from '@vault-collab/shared';
import { yCollab, ySyncAnnotation, yUndoManagerKeymap } from 'y-codemirror.next';
import { bringIn } from './bring-in.ts';
import { liveCursors } from './cursors.ts';
import type { LiveNote } from './manager.ts';

// The binding of live notes to the editor of Obsidian (CodeMirror 6). Obsidian
// uses the same editor for the next file in its tab. Thus the binding follows
// the file that the editor shows, not the editor.

export interface LiveEditorHost {
  fileOf(state: EditorState): string | null;
  /**
   * Null when the file cannot be live: it is not Markdown, it is outside all the
   * mounts, the device is logged out, or the service rejects it. The promise
   * rejects when there is no connection to the service. Then the editor tries
   * again later.
   */
  acquire(path: string): Promise<LiveNote | null>;
  release(note: LiveNote): void;
  /**
   * The last text that the file had in common with other devices: at the end of
   * its live state, or at the last Sync now. Null when there is none.
   */
  baseText(path: string): Promise<string | null>;
  /**
   * The editor shows a text that cannot go into the live note. A sync must make
   * the file and the note the same. Until then, the editor tries again.
   */
  syncFirst(path: string): void;
  /** At the end of the live state of a note. `text` is the base for later edits. */
  rememberBase(path: string, text: string): Promise<void>;
  /** Call `listener` when the app or the network comes back. Returns a function that stops this. */
  onWake(listener: () => void): () => void;
  /**
   * A rename changes the path of the file in an editor, but there is no editor
   * update. Without this call, the note stays live with its old name.
   */
  onRename?(listener: (from: string) => void): () => void;
}

const compartment = new Compartment();

/** Changes from other users must not go into the undo history of Obsidian. */
const othersOutOfHistory = EditorState.transactionExtender.of((tr) =>
  tr.annotation(ySyncAnnotation) !== undefined ? { annotations: Transaction.addToHistory.of(false) } : null,
);

/**
 * Obsidian sets contenteditable through its own content attributes, which have
 * priority over EditorView.editable. The first value of each facet applies. Thus
 * these values must be first.
 */
const readOnly: Extension = [
  EditorState.readOnly.of(true),
  Prec.highest([EditorView.editable.of(false), EditorView.contentAttributes.of({ contenteditable: 'false' })]),
];

function liveExtensions(host: LiveEditorHost, note: LiveNote): Extension {
  return [
    // If a change occurs after the editor shows a different file, the change is
    // for that file, not for the note. The same transaction removes the binding
    // of the note, before yCollab can send the change to the note.
    EditorState.transactionFilter.of((tr) =>
      tr.docChanged && host.fileOf(tr.startState) !== note.path ? [tr, { effects: compartment.reconfigure([]) }] : tr,
    ),
    // yCollab gets no awareness, because its cursors put names into the editor as text (cursors.ts).
    yCollab(note.text, null, { undoManager: note.undoManager }),
    liveCursors(note.text, note.awareness),
    // Mod-z and Mod-Shift-z undo only the live edits of this user, before the history of Obsidian gets the keys.
    Prec.highest(keymap.of(yUndoManagerKeymap)),
    othersOutOfHistory,
    note.mode === 'ro' ? readOnly : [],
  ];
}

/** The maximum time that a closed or renamed note stays live, until the service has the last edits. */
const CONFIRM_MS = 5_000;

const RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000];

export function liveEditor(host: LiveEditorHost): Extension {
  class Binding {
    private readonly view: EditorView;
    private path: string | null = null;
    private note: LiveNote | null = null;
    private stopListening: (() => void) | null = null;
    /** Increases each time that the file changes. Thus the binding ignores a late answer for the previous file. */
    private generation = 0;
    private retry: ReturnType<typeof setTimeout> | null = null;
    private stopWaking: (() => void) | null = null;
    private readonly stopRename: (() => void) | null;
    private attempts = 0;
    private destroyed = false;
    /** After a lost connection: the ended note, which has the base for the later changes. */
    private lost: LiveNote | null = null;
    /** The note waits for a sync, because its text cannot go into the live note. */
    private waits = false;

    constructor(view: EditorView) {
      this.view = view;
      this.stopRename =
        host.onRename?.((from) => {
          if (from === this.path) queueMicrotask(() => this.follow());
        }) ?? null;
      queueMicrotask(() => this.follow());
    }

    update(_update: ViewUpdate): void {
      if (host.fileOf(this.view.state) !== this.path) queueMicrotask(() => this.follow());
    }

    destroy(): void {
      this.destroyed = true;
      this.stopRename?.();
      this.unbind();
    }

    private follow(): void {
      if (this.destroyed) return;
      const path = host.fileOf(this.view.state);
      if (path === this.path) return;
      this.unbind();
      this.path = path;
      this.attempts = 0;
      this.lost = null;
      this.waits = false;
      if (path) void this.bind(path);
    }

    private async bind(path: string): Promise<void> {
      const generation = ++this.generation;
      let note: LiveNote | null;
      try {
        note = await host.acquire(path);
      } catch {
        if (!this.destroyed && generation === this.generation) this.scheduleRetry(path);
        return;
      }
      if (this.destroyed || generation !== this.generation || !note || note.ended) {
        if (note) host.release(note);
        return;
      }
      // Before the binding, the editor must show the same text as the document.
      // The changes of the device go into the document first.
      if (this.view.state.doc.toString() !== note.text.toString()) {
        // A note that is new on this device and is not in Git has no common text. All its text is from this device.
        const base =
          this.lost?.baseFor(note.text.toString()) ??
          (await host.baseText(path).catch(() => null)) ??
          (note.text.length === 0 ? '' : null);
        if (this.destroyed || generation !== this.generation || note.ended) {
          host.release(note);
          return;
        }
        const local = this.view.state.doc.toString();
        if (local !== note.text.toString()) {
          // A read-only share accepts no edits.
          const merged = note.mode === 'ro' || base === null ? null : bringIn(note.text, base, local);
          if (merged === null) {
            this.waitForSync(path, note);
            return;
          }
          const changes = textEdits(local, merged).map((e) => ({
            from: e.index,
            to: e.index + e.remove,
            insert: e.insert,
          }));
          this.view.dispatch({ changes, annotations: Transaction.addToHistory.of(false) });
        }
      }
      this.lost = null;
      this.waits = false;
      this.note = note;
      this.attempts = 0;
      this.view.dispatch({ effects: compartment.reconfigure(liveExtensions(host, note)) });
      let mode = note.mode;
      this.stopListening = note.onChange((n) => {
        if (n.ended) {
          const offline = n.ended === 'offline';
          if (offline) this.lost = n;
          this.unbind();
          if (offline && this.path === path) this.scheduleRetry(path);
        } else if (n.mode !== mode) {
          mode = n.mode;
          this.view.dispatch({ effects: compartment.reconfigure(liveExtensions(host, n)) });
        }
      });
    }

    /**
     * The sync has the rules for conflicts, and makes a conflict copy if it is
     * necessary. After that, the text of the file goes into the live note.
     */
    private waitForSync(path: string, note: LiveNote): void {
      host.release(note);
      // The sync records a newer base.
      this.lost = null;
      if (!this.waits) this.attempts = 0;
      this.waits = true;
      host.syncFirst(path);
      this.scheduleRetry(path);
    }

    private unbind(): void {
      this.generation++;
      this.cancelRetry();
      this.stopListening?.();
      this.stopListening = null;
      const note = this.note;
      this.note = null;
      if (!note) return;
      if (!this.destroyed) this.view.dispatch({ effects: compartment.reconfigure([]) });
      const path = this.path;
      const close = (base: string) => {
        if (path) void host.rememberBase(path, base).catch(() => {});
        host.release(note);
      };
      // While the note is live, no sync changes its path. If it ended now, the
      // next sync would not know that the last edits are from this device. After
      // a rename, the note would then come back with its old name. Edits of other
      // users during the wait are not in the editor. Thus they are not in the base.
      const { synced } = note;
      const text = note.text.toString();
      const confirmed = note.whenConfirmed(CONFIRM_MS);
      if (confirmed) void confirmed.then((ok) => close(ok ? text : synced));
      else close(synced);
    }

    private scheduleRetry(path: string): void {
      if (this.destroyed || this.retry) return;
      const delay = RETRY_MS[Math.min(this.attempts++, RETRY_MS.length - 1)]!;
      const now = () => {
        this.cancelRetry();
        if (!this.destroyed && this.path === path && !this.note) void this.bind(path);
      };
      this.retry = setTimeout(now, delay);
      this.stopWaking = host.onWake(now);
    }

    private cancelRetry(): void {
      if (this.retry) clearTimeout(this.retry);
      this.retry = null;
      this.stopWaking?.();
      this.stopWaking = null;
    }
  }

  return [compartment.of([]), ViewPlugin.fromClass(Binding)];
}
