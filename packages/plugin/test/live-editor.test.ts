// @vitest-environment jsdom

import { history, undo } from '@codemirror/commands';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { afterEach, describe, expect, it } from 'vitest';
import { yUndoManagerKeymap } from 'y-codemirror.next';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { type LiveEditorHost, liveEditor } from '../src/live/editor.ts';
import { LiveNote } from '../src/live/manager.ts';

// The editor binding in a headless CodeMirror view, with Obsidian's undo
// history in it. Each live note is a Yjs document wired to a second one that
// stands for everyone else, so no service is needed.

/** A live note, and the document of "the others" it syncs with. */
function liveNote(path: string, text: string) {
  const others = new Y.Doc();
  others.getText('content').insert(0, text);
  const note = new LiveNote(
    `id-${path}`,
    path,
    'rw',
    (n) => ({ awareness: new Awareness(n.ydoc), destroy() {}, attach() {} }) as unknown as HocuspocusProvider,
  );
  Y.applyUpdate(note.ydoc, Y.encodeStateAsUpdate(others), 'net');
  note.ydoc.on('update', (u: Uint8Array, origin: unknown) => origin !== 'net' && Y.applyUpdate(others, u, 'net'));
  others.on('update', (u: Uint8Array, origin: unknown) => origin !== 'net' && Y.applyUpdate(note.ydoc, u, 'net'));
  note.synced = text;
  return { note, others: others.getText('content') };
}

let file: string | null = 'Trip.md';
const notes = new Map<string, LiveNote>();
const released: string[] = [];
const remembered: [string, string][] = [];
const wakers = new Set<() => void>();
const renamers = new Set<(from: string) => void>();
let base: string | null = null;

const host: LiveEditorHost = {
  fileOf: () => file,
  acquire: async (path) => notes.get(path) ?? null,
  release: (note) => void released.push(note.path),
  baseText: async () => base,
  rememberBase: async (path, text) => void remembered.push([path, text]),
  onWake: (listener) => {
    wakers.add(listener);
    return () => wakers.delete(listener);
  },
  onRename: (listener) => {
    renamers.add(listener);
    return () => renamers.delete(listener);
  },
};

let view: EditorView | null = null;
function editor(text: string): EditorView {
  view = new EditorView({
    state: EditorState.create({ doc: text, extensions: [history(), liveEditor(host)] }),
    parent: document.body,
  });
  return view;
}

const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const type = (v: EditorView, at: number, text: string) =>
  v.dispatch({ changes: { from: at, insert: text }, userEvent: 'input.type' });

afterEach(() => {
  view?.destroy();
  view = null;
  notes.clear();
  released.length = 0;
  remembered.length = 0;
  wakers.clear();
  renamers.clear();
  file = 'Trip.md';
  base = null;
});

describe('the live editor binding', () => {
  it('binds a note whose text matches, and carries edits both ways', async () => {
    const { note, others } = liveNote('Trip.md', 'tent\n');
    notes.set('Trip.md', note);
    const v = editor('tent\n');
    await settle();
    type(v, 0, '- ');
    expect(note.text.toString()).toBe('- tent\n');
    others.insert(others.length, '- stove\n');
    expect(v.state.doc.toString()).toBe('- tent\n- stove\n');
  });

  it("undoes only one's own edits, with Mod-z and with Obsidian's history", async () => {
    const { note, others } = liveNote('Trip.md', 'a\n');
    notes.set('Trip.md', note);
    const v = editor('a\n');
    await settle();

    type(v, 2, 'mine\n');
    others.insert(0, 'theirs\n');
    // Obsidian's Undo command runs CodeMirror's history, which never took the others' edit.
    expect(undo(v)).toBe(true);
    expect(v.state.doc.toString()).toBe('theirs\na\n');

    note.undoManager.stopCapturing();
    type(v, v.state.doc.length, 'mine again\n');
    others.insert(0, 'more of theirs\n');
    // Mod-z: Yjs's UndoManager.
    yUndoManagerKeymap.find((k) => k.key === 'Mod-z')!.run!(v);
    expect(v.state.doc.toString()).toBe('more of theirs\ntheirs\na\n');
    expect(others.toString()).toBe('more of theirs\ntheirs\na\n');
  });

  it('brings edits made away from the note in before binding, against the base', async () => {
    const { note, others } = liveNote('Trip.md', 'a\nb\nlive\n');
    notes.set('Trip.md', note);
    base = 'a\nb\n';
    const v = editor('a\nb, edited offline\n');
    await settle();
    expect(v.state.doc.toString()).toBe('a\nb, edited offline\nlive\n');
    expect(others.toString()).toBe('a\nb, edited offline\nlive\n');
    // Bound: typing goes live.
    type(v, 0, '# ');
    expect(others.toString()).toBe('# a\nb, edited offline\nlive\n');
  });

  it('leaves a differing note alone when there is no base to merge against', async () => {
    const { note, others } = liveNote('Trip.md', 'from the others\n');
    notes.set('Trip.md', note);
    const v = editor('mine\n');
    await settle();
    expect(v.state.doc.toString()).toBe('mine\n');
    expect(others.toString()).toBe('from the others\n');
    expect(released).toEqual(['Trip.md']);
  });

  it('makes a read-only note not editable, and editable again', async () => {
    const { note } = liveNote('Trip.md', 'x\n');
    note.mode = 'ro';
    notes.set('Trip.md', note);
    const v = editor('x\n');
    await settle();
    expect(v.state.readOnly).toBe(true);
    expect(v.contentDOM.getAttribute('contenteditable')).toBe('false');
    note.mode = 'rw';
    note.changed();
    expect(v.state.readOnly).toBe(false);
    expect(v.contentDOM.getAttribute('contenteditable')).toBe('true');
  });

  it('follows the file when the editor is reused for another note', async () => {
    const first = liveNote('Trip.md', 'trip\n');
    const second = liveNote('Route.md', 'route\n');
    notes.set('Trip.md', first.note);
    notes.set('Route.md', second.note);
    const v = editor('trip\n');
    await settle();
    // Obsidian opens Route.md in the same tab.
    file = 'Route.md';
    v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: 'route\n' } });
    await settle();
    expect(released).toEqual(['Trip.md']);
    expect(remembered).toEqual([['Trip.md', 'trip\n']]);
    type(v, 0, 'north ');
    expect(second.others.toString()).toBe('north route\n');
    expect(first.others.toString()).toBe('trip\n');
  });

  it('after a dropped connection, binds a fresh note and brings in what was typed meanwhile', async () => {
    const { note, others } = liveNote('Trip.md', 'one\n');
    notes.set('Trip.md', note);
    const v = editor('one\n');
    await settle();
    note.ended = 'offline';
    note.changed();
    type(v, v.state.doc.length, 'typed offline\n');
    expect(others.toString()).toBe('one\n');

    // The service built the note again, and someone else typed in it.
    const fresh = liveNote('Trip.md', 'one\nlive meanwhile\n');
    notes.set('Trip.md', fresh.note);
    await settle(2_200);
    expect(v.state.doc.toString()).toBe('one\ntyped offline\nlive meanwhile\n');
    expect(fresh.others.toString()).toBe('one\ntyped offline\nlive meanwhile\n');
    expect(others.toString()).toBe('one\n');
  });

  it('binds again at once when the app wakes, without waiting for the retry', async () => {
    const { note } = liveNote('Trip.md', 'one\n');
    notes.set('Trip.md', note);
    const v = editor('one\n');
    await settle();
    note.ended = 'offline';
    note.changed();
    expect(wakers.size).toBe(1);
    const fresh = liveNote('Trip.md', 'one\nwhile away\n');
    notes.set('Trip.md', fresh.note);
    for (const wake of [...wakers]) wake();
    await settle();
    expect(v.state.doc.toString()).toBe('one\nwhile away\n');
    expect(wakers.size).toBe(0);
  });

  it("draws the others' cursors without putting their names into the text", async () => {
    const { note, others } = liveNote('Trip.md', 'Therme\n');
    notes.set('Trip.md', note);
    const v = editor('Therme\n');
    await settle();
    // Bob, on another device, with his cursor at the end of the word.
    const bob = new Awareness(others.doc!);
    bob.setLocalState({
      user: { name: 'bob', color: '#aa3355' },
      cursor: {
        anchor: Y.createRelativePositionFromTypeIndex(others, 6),
        head: Y.createRelativePositionFromTypeIndex(others, 6),
      },
    });
    applyAwarenessUpdate(note.awareness, encodeAwarenessUpdate(bob, [bob.clientID]), 'net');

    const caret = v.contentDOM.querySelector<HTMLElement>('.vc-live-caret');
    expect(caret?.getAttribute('data-name')).toBe('bob');
    expect(caret?.style.getPropertyValue('--vc-live-color')).toBe('#aa3355');
    // The name is CSS generated content: no text a keyboard or CodeMirror could read into the note.
    expect(caret?.textContent).toBe('');
    expect(v.contentDOM.textContent).not.toContain('bob');

    type(v, 6, ' Bad');
    expect(others.toString()).toBe('Therme Bad\n');
    bob.destroy();
  });

  it("keeps a colour that is not a hex colour out of the others' cursor", async () => {
    const { note, others } = liveNote('Trip.md', 'x\n');
    notes.set('Trip.md', note);
    const v = editor('x\n');
    await settle();
    const eve = new Awareness(others.doc!);
    eve.setLocalState({
      user: { name: 'eve', color: 'red; background-image: url(https://example.invalid/)' },
      cursor: {
        anchor: Y.createRelativePositionFromTypeIndex(others, 0),
        head: Y.createRelativePositionFromTypeIndex(others, 1),
      },
    });
    applyAwarenessUpdate(note.awareness, encodeAwarenessUpdate(eve, [eve.clientID]), 'net');
    expect(v.contentDOM.querySelector<HTMLElement>('.vc-live-caret')?.style.getPropertyValue('--vc-live-color')).toBe(
      '#30bced',
    );
    const selection = v.contentDOM.querySelector<HTMLElement>('.vc-live-selection');
    expect(selection?.style.backgroundColor).toBe('rgba(48, 188, 237, 0.2)');
    expect(selection?.getAttribute('style')).not.toContain('url');
    eve.destroy();
  });

  it('sends its own cursor to the others while focused', async () => {
    const { note } = liveNote('Trip.md', 'tent\n');
    notes.set('Trip.md', note);
    const v = editor('tent\n');
    await settle();
    v.focus();
    v.dispatch({ selection: { anchor: 2 } });
    const cursor = (note.awareness.getLocalState() as { cursor?: { head: unknown } }).cursor;
    expect(cursor).toBeTruthy();
    const head = Y.createAbsolutePositionFromRelativePosition(
      Y.createRelativePositionFromJSON(cursor!.head),
      note.ydoc,
    );
    expect(head?.index).toBe(2);
  });

  it('leaves a note renamed while live at once, without waiting for an editor update', async () => {
    const old = liveNote('Draft.md', 'typed\n');
    const renamed = liveNote('Final.md', '');
    notes.set('Draft.md', old.note);
    notes.set('Final.md', renamed.note);
    file = 'Draft.md';
    const v = editor('typed\n');
    await settle();
    // Obsidian renames the file: the editor shows the same text, and no transaction happens.
    file = 'Final.md';
    for (const listener of [...renamers]) listener('Draft.md');
    await settle();
    expect(released).toEqual(['Draft.md']);
    expect(remembered).toEqual([['Draft.md', 'typed\n']]);
    // Live under the new name, with the text brought in.
    expect(renamed.others.toString()).toBe('typed\n');
    type(v, v.state.doc.length, 'more\n');
    expect(renamed.others.toString()).toBe('typed\nmore\n');
    expect(old.others.toString()).toBe('typed\n');
  });
});
