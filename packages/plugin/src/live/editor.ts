import { Compartment, EditorState, type Extension, Prec, Transaction } from '@codemirror/state';
import { EditorView, keymap, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { yCollab, ySyncAnnotation, yUndoManagerKeymap } from 'y-codemirror.next';
import type { LiveNote } from './manager.ts';

// The binding of live notes to Obsidian's editor (CodeMirror 6). Every editor
// carries one compartment, empty while its note is not live. Obsidian reuses
// an editor for the next file opened in its tab, so the binding follows the
// file the editor shows, not the editor.

/** What the editor binding needs from the plugin. */
export interface LiveEditorHost {
  /** The vault path of the file an editor shows, or null. */
  fileOf(view: EditorView): string | null;
  /**
   * The live note for a vault path; null when the file can't be live (not
   * Markdown, outside every mount, logged out, refused). Rejects when the
   * service is out of reach, and the editor tries again later.
   */
  acquire(path: string): Promise<LiveNote | null>;
  release(note: LiveNote): void;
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

function liveExtensions(note: LiveNote): Extension {
  return [
    yCollab(note.text, note.awareness, { undoManager: note.undoManager }),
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
    private attempts = 0;
    private destroyed = false;

    constructor(view: EditorView) {
      this.view = view;
      queueMicrotask(() => this.follow());
    }

    update(_update: ViewUpdate): void {
      // Obsidian reuses the editor when another file opens in the tab.
      if (host.fileOf(this.view) !== this.path) queueMicrotask(() => this.follow());
    }

    destroy(): void {
      this.destroyed = true;
      this.unbind();
    }

    private follow(): void {
      if (this.destroyed) return;
      const path = host.fileOf(this.view);
      if (path === this.path) return;
      this.unbind();
      this.path = path;
      this.attempts = 0;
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
      // A note whose text differs here is left out for now; bringing the
      // differences in is a step of its own (design doc: Offline edits).
      if (this.view.state.doc.toString() !== note.text.toString()) {
        host.release(note);
        return;
      }
      this.note = note;
      this.attempts = 0;
      this.view.dispatch({ effects: compartment.reconfigure(liveExtensions(note)) });
      let mode = note.mode;
      this.stopListening = note.onChange((n) => {
        if (n.ended) {
          const offline = n.ended === 'offline';
          this.unbind();
          if (offline && this.path === path) this.scheduleRetry(path);
        } else if (n.mode !== mode) {
          mode = n.mode;
          this.view.dispatch({ effects: compartment.reconfigure(liveExtensions(n)) });
        }
      });
    }

    private unbind(): void {
      this.generation++;
      if (this.retry) clearTimeout(this.retry);
      this.retry = null;
      this.stopListening?.();
      this.stopListening = null;
      const note = this.note;
      this.note = null;
      if (note) {
        if (!this.destroyed) this.view.dispatch({ effects: compartment.reconfigure([]) });
        host.release(note);
      }
    }

    private scheduleRetry(path: string): void {
      if (this.destroyed || this.retry) return;
      const delay = RETRY_MS[Math.min(this.attempts++, RETRY_MS.length - 1)]!;
      this.retry = setTimeout(() => {
        this.retry = null;
        if (!this.destroyed && this.path === path && !this.note) void this.bind(path);
      }, delay);
    }
  }

  return [compartment.of([]), ViewPlugin.fromClass(Binding)];
}
