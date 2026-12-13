import type { Range } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  type PluginValue,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view';
import type { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

// The cursors and selections of other users in a live note, and the cursor of
// this device for the other users, through Yjs awareness (design doc: Live
// co-editing, presence).
//
// This code replaces the remote selections of y-codemirror.next. The caret
// there puts the name of the person into the editor as text. A phone keyboard
// that changes the word at the cursor reads that text as part of the word. Thus
// the name went into the note.
//
// Here, the caret is an empty element. Its name and dot are CSS generated
// content. For CodeMirror, the browser and a keyboard, that content is not part
// of the editable text.

/** The awareness data of a different device. All the fields can be missing or incorrect. */
interface RemoteState {
  user?: { name?: unknown; color?: unknown; colorLight?: unknown };
  cursor?: { anchor?: unknown; head?: unknown } | null;
}

const DEFAULT_COLOR = '#30bced';
/** Colors come from other devices and go into a style. Thus only hex values are permitted. */
const HEX_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

function hexColor(value: unknown, fallback: string): string {
  return typeof value === 'string' && HEX_COLOR.test(value) ? value : fallback;
}

class Caret extends WidgetType {
  readonly color: string;
  readonly name: string;

  constructor(color: string, name: string) {
    super();
    this.color = color;
    this.name = name;
  }

  toDOM(): HTMLElement {
    const caret = document.createElement('span');
    caret.className = 'vc-live-caret';
    caret.style.setProperty('--vc-live-color', this.color);
    caret.setAttribute('data-name', this.name);
    caret.setAttribute('aria-hidden', 'true');
    return caret;
  }

  override eq(other: Caret): boolean {
    return other.color === this.color && other.name === this.name;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

const theme = EditorView.baseTheme({
  '.vc-live-selection': {},
  '.vc-live-caret': {
    position: 'relative',
    display: 'inline-block',
    width: '0',
    height: '1.2em',
    verticalAlign: 'text-bottom',
    borderLeft: '2px solid var(--vc-live-color)',
    marginLeft: '-1px',
    marginRight: '-1px',
    boxSizing: 'border-box',
  },
  '.vc-live-caret::before': {
    content: '""',
    position: 'absolute',
    top: '-0.2em',
    left: '-0.25em',
    width: '0.4em',
    height: '0.4em',
    borderRadius: '50%',
    backgroundColor: 'var(--vc-live-color)',
    transition: 'transform .3s ease-in-out',
  },
  '.vc-live-caret:hover::before': { transform: 'scale(0)' },
  '.vc-live-caret::after': {
    content: 'attr(data-name)',
    position: 'absolute',
    bottom: '100%',
    left: '-2px',
    padding: '0 2px',
    fontSize: '.75em',
    fontStyle: 'normal',
    fontWeight: 'normal',
    lineHeight: 'normal',
    whiteSpace: 'nowrap',
    color: 'white',
    backgroundColor: 'var(--vc-live-color)',
    userSelect: 'none',
    pointerEvents: 'none',
    zIndex: '101',
    opacity: '0',
    transition: 'opacity .3s ease-in-out',
  },
  '.vc-live-caret:hover::after': { opacity: '1' },
});

function absolute(json: unknown, ydoc: Y.Doc, text: Y.Text): number | null {
  if (json == null || typeof json !== 'object') return null;
  try {
    const pos = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(json), ydoc);
    return pos && pos.type === text ? pos.index : null;
  } catch {
    return null;
  }
}

/** Sends the cursor of this device to the other users, and draws their cursors. */
export function liveCursors(text: Y.Text, awareness: Awareness) {
  const ydoc = text.doc!;

  class Cursors implements PluginValue {
    decorations: DecorationSet = Decoration.none;
    private readonly listener: (changes: { added: number[]; updated: number[]; removed: number[] }) => void;

    constructor(view: EditorView) {
      this.listener = ({ added, updated, removed }) => {
        // Only changes from other devices must be drawn here. The editor
        // updates of this device include its own changes.
        if ([...added, ...updated, ...removed].some((id) => id !== ydoc.clientID)) view.dispatch({});
      };
      awareness.on('change', this.listener);
      this.draw(view);
    }

    update(update: ViewUpdate): void {
      this.publish(update.view);
      this.draw(update.view);
    }

    destroy(): void {
      awareness.off('change', this.listener);
    }

    private publish(view: EditorView): void {
      const local = awareness.getLocalState() as RemoteState | null;
      if (local == null) return;
      const focused = view.hasFocus && view.dom.ownerDocument.hasFocus();
      if (!focused) return;
      const sel = view.state.selection.main;
      const anchor = Y.createRelativePositionFromTypeIndex(text, sel.anchor);
      const head = Y.createRelativePositionFromTypeIndex(text, sel.head);
      const current = local.cursor;
      if (
        current?.anchor &&
        current.head &&
        Y.compareRelativePositions(Y.createRelativePositionFromJSON(current.anchor), anchor) &&
        Y.compareRelativePositions(Y.createRelativePositionFromJSON(current.head), head)
      ) {
        return;
      }
      awareness.setLocalStateField('cursor', { anchor, head });
    }

    private draw(view: EditorView): void {
      const doc = view.state.doc;
      const ranges: Range<Decoration>[] = [];
      awareness.getStates().forEach((raw, client) => {
        if (client === ydoc.clientID) return;
        const state = raw as RemoteState;
        const anchor = absolute(state.cursor?.anchor, ydoc, text);
        const head = absolute(state.cursor?.head, ydoc, text);
        if (anchor === null || head === null || anchor > doc.length || head > doc.length) return;
        const color = hexColor(state.user?.color, DEFAULT_COLOR);
        const light = hexColor(state.user?.colorLight, `${color}33`);
        const name = typeof state.user?.name === 'string' ? state.user.name : '';
        const from = Math.min(anchor, head);
        const to = Math.max(anchor, head);
        if (from < to) {
          const mark = Decoration.mark({
            class: 'vc-live-selection',
            attributes: { style: `background-color: ${light}` },
          });
          // One mark for each line, because a selection mark must not include a line break.
          for (let pos = from; pos < to; ) {
            const line = doc.lineAt(pos);
            const end = Math.min(line.to, to);
            if (end > pos) ranges.push(mark.range(pos, end));
            pos = line.to + 1;
          }
        }
        ranges.push(
          Decoration.widget({
            // The cursor of this device stays outside the selection of the other user.
            side: head - anchor > 0 ? -1 : 1,
            widget: new Caret(color, name),
          }).range(head),
        );
      });
      this.decorations = Decoration.set(ranges, true);
    }
  }

  return [theme, ViewPlugin.fromClass(Cursors, { decorations: (v) => v.decorations })];
}
