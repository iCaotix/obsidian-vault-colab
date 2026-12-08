import { Compartment, EditorState, type Extension, Prec, Transaction } from '@codemirror/state';
import { EditorView, keymap, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { textEdits } from '@vault-colab/shared';
import { yCollab, ySyncAnnotation, yUndoManagerKeymap } from 'y-codemirror.next';
import { bringIn } from './bring-in.ts';
import { liveCursors } from './cursors.ts';
import type { LiveNote } from './manager.ts';

// The binding of live notes to Obsidian's editor (CodeMirror 6). Every editor
// carries one compartment, empty while its note is not live. Obsidian reuses
// an editor for the next file opened in its tab, so the binding follows the
// file the editor shows, not the editor.

/** What the editor binding needs from the plugin. */
export interface LiveEditorHost {
  /** The vault path of the file an editor state shows, or null. */
  fileOf(state: EditorState): string | null;
  /**
   * The live note for a vault path; null when the file can't be live (not
   * Markdown, outside every mount, logged out, refused). Rejects when the
   * service is out of reach, and the editor tries again later.
   */
  acquire(path: string): Promise<LiveNote | null>;
  release(note: LiveNote): void;
  /**
   * The last text the file had in common with others: when it left live, or
   * at the last Sync now. Null when there is none.
   */
  baseText(path: string): Promise<string | null>;
  /** A note leaves live: what it had in common with the document is the base for edits after it. */
  rememberBase(path: string, text: string): Promise<void>;
  /** Call `listener` when the app or the network comes back; answers a function that stops it. */
  onWake(listener: () => void): () => void;
  /**
   * Call `listener` when a file is renamed. A rename changes the path of the
   * file an editor shows without any editor update, so the binding has to hear
   * of it, or the note would stay live under its old name.
   */
  onRename?(listener: (from: string) => void): () => void;
}

const compartment = new Compartment();

/** Changes from others come through Yjs; Obsidian's own undo history must not take them. */
const othersOutOfHistory = EditorState.transactionExtender.of((tr) =>
  tr.annotation(ySyncAnnotation) !== undefined ? { annotations: Transaction.addToHistory.of(false) } : null,
);

/**
 * A read-only share's note. Obsidian sets contenteditable through its own
 * content attributes, which win over EditorView.editable; the first value of
 * both wins, so these go first.
 */
const readOnly: Extension = [
  EditorState.readOnly.of(true),
  Prec.highest([EditorView.editable.of(false), EditorView.contentAttributes.of({ contenteditable: 'false' })]),
];

function liveExtensions(host: LiveEditorHost, note: LiveNote): Extension {
  return [
    // A change that arrives once the editor shows another file is that file's,
    // never the note's: the note is unbound in the same transaction, before
    // yCollab could send the change to it.
    EditorState.transactionFilter.of((tr) =>
      tr.docChanged && host.fileOf(tr.startState) !== note.path ? [tr, { effects: compartment.reconfigure([]) }] : tr,
    ),
    // No awareness for yCollab: its cursors put names into the editor as text, which a phone's keyboard took into the note.
    yCollab(note.text, null, { undoManager: note.undoManager }),
    liveCursors(note.text, note.awareness),
    // Mod-z and Mod-Shift-z undo one's own live edits, before Obsidian's history sees them.
    Prec.highest(keymap.of(yUndoManagerKeymap)),
    othersOutOfHistory,
    note.mode === 'ro' ? readOnly : [],
  ];
}

/** Retries for a note that could not go live because the service was out of reach. */
const RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000];

export function liveEditor(host: LiveEditorHost): Extension {
  class Binding {
    private readonly view: EditorView;
    private path: string | null = null;
    private note: LiveNote | null = null;
    private stopListening: (() => void) | null = null;
    /** Bumped whenever the file changes, so a late answer for the previous one is dropped. */
    private generation = 0;
    private retry: ReturnType<typeof setTimeout> | null = null;
    private stopWaking: (() => void) | null = null;
    private readonly stopRename: (() => void) | null;
    private attempts = 0;
    private destroyed = false;
    /** After a dropped connection: the text the service last had all of, for bringing in what came after. */
    private synced: string | null = null;

    constructor(view: EditorView) {
      this.view = view;
      this.stopRename =
        host.onRename?.((from) => {
          if (from === this.path) queueMicrotask(() => this.follow());
        }) ?? null;
      queueMicrotask(() => this.follow());
    }

    update(_update: ViewUpdate): void {
      // Obsidian reuses the editor when another file opens in the tab.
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
      this.synced = null;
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
      // The editor must show exactly the document's text before they are bound.
      // A device's own changes go into the document first (design doc: Offline edits).
      if (this.view.state.doc.toString() !== note.text.toString()) {
        // A note new on this device and missing from Git has nothing to share yet: all of it is the device's.
        const base =
          this.synced ?? (await host.baseText(path).catch(() => null)) ?? (note.text.length === 0 ? '' : null);
        if (this.destroyed || generation !== this.generation || note.ended) {
          host.release(note);
          return;
        }
        const local = this.view.state.doc.toString();
        if (local !== note.text.toString()) {
          // A read-only share takes no edits: the note stays as it is, and Sync now keeps it as a conflict copy.
          if (note.mode === 'ro' || base === null) {
            host.release(note);
            return;
          }
          const merged = bringIn(note.text, base, local);
          const changes = textEdits(local, merged).map((e) => ({
            from: e.index,
            to: e.index + e.remove,
            insert: e.insert,
          }));
          this.view.dispatch({ changes, annotations: Transaction.addToHistory.of(false) });
        }
      }
      this.synced = null;
      this.note = note;
      this.attempts = 0;
      this.view.dispatch({ effects: compartment.reconfigure(liveExtensions(host, note)) });
      let mode = note.mode;
      this.stopListening = note.onChange((n) => {
        if (n.ended) {
          const offline = n.ended === 'offline';
          if (offline) this.synced = n.synced;
          this.unbind();
          if (offline && this.path === path) this.scheduleRetry(path);
        } else if (n.mode !== mode) {
          mode = n.mode;
          this.view.dispatch({ effects: compartment.reconfigure(liveExtensions(host, n)) });
        }
      });
    }

    private unbind(): void {
      this.generation++;
      this.cancelRetry();
      this.stopListening?.();
      this.stopListening = null;
      const note = this.note;
      this.note = null;
      if (note && this.path) void host.rememberBase(this.path, note.synced).catch(() => {});
      if (note) {
        if (!this.destroyed) this.view.dispatch({ effects: compartment.reconfigure([]) });
        host.release(note);
      }
    }

    private scheduleRetry(path: string): void {
      if (this.destroyed || this.retry) return;
      const delay = RETRY_MS[Math.min(this.attempts++, RETRY_MS.length - 1)]!;
      const now = () => {
        this.cancelRetry();
        if (!this.destroyed && this.path === path && !this.note) void this.bind(path);
      };
      this.retry = setTimeout(now, delay);
      // Back in the foreground or online again: no need to wait for the timer.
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
