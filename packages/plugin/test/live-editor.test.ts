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

// Each live note is a Yjs document that is connected to a second one, which
// represents all the other users. Thus a service is not necessary.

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
  made.push(note);
  return { note, others: others.getText('content') };
}

let file: string | null = 'Trip.md';
const notes = new Map<string, LiveNote>();
/** All the notes of a test. */
const made: LiveNote[] = [];
const released: string[] = [];
const remembered: [string, string][] = [];
const wakers = new Set<() => void>();
const renamers = new Set<(from: string) => void>();
/** The notes that wait for a sync. */
const toSync: string[] = [];
let base: string | null = null;

const host: LiveEditorHost = {
  fileOf: () => file,
  acquire: async (path) => notes.get(path) ?? null,
  release: (note) => void released.push(note.path),
  baseText: async () => base,
  syncFirst: (path) => void toSync.push(path),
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

afterEach(async () => {
  view?.destroy();
  view = null;
  // A closed note waits for the service. Without this, it ends during a later test.
  for (const note of made.splice(0)) note.stopWaiting();
  await settle(0);
  notes.clear();
  released.length = 0;
  remembered.length = 0;
  wakers.clear();
  renamers.clear();
  toSync.length = 0;
  file = 'Trip.md';
  base = null;
});

describe('the live editor binding', () => {
  it('binds a note that has the same text, and sends edits in the two directions', async () => {
    const { note, others } = liveNote('Trip.md', 'tent\n');
    notes.set('Trip.md', note);
    const v = editor('tent\n');
    await settle();
    type(v, 0, '- ');
    expect(note.text.toString()).toBe('- tent\n');
    others.insert(others.length, '- stove\n');
    expect(v.state.doc.toString()).toBe('- tent\n- stove\n');
  });

  it("undoes only the user's own edits, with Mod-z and with the history of Obsidian", async () => {
    const { note, others } = liveNote('Trip.md', 'a\n');
    notes.set('Trip.md', note);
    const v = editor('a\n');
    await settle();

    type(v, 2, 'mine\n');
    others.insert(0, 'theirs\n');
    // The Undo command of Obsidian runs the history of CodeMirror, which does not contain the edit of the others.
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

  it('adds edits from outside the live note before the binding, against the base', async () => {
    const { note, others } = liveNote('Trip.md', 'a\nb\nc\nlive\n');
    notes.set('Trip.md', note);
    base = 'a\nb\nc\n';
    const v = editor('a, edited offline\nb\nc\n');
    await settle();
    expect(v.state.doc.toString()).toBe('a, edited offline\nb\nc\nlive\n');
    expect(others.toString()).toBe('a, edited offline\nb\nc\nlive\n');
    // The binding is complete. Typed text goes live.
    type(v, 0, '# ');
    expect(others.toString()).toBe('# a, edited offline\nb\nc\nlive\n');
    expect(toSync).toEqual([]);
  });

  it('does not change a note with a different text when there is no base for a merge', async () => {
    const { note, others } = liveNote('Trip.md', 'from the others\n');
    notes.set('Trip.md', note);
    const v = editor('mine\n');
    await settle();
    expect(v.state.doc.toString()).toBe('mine\n');
    expect(others.toString()).toBe('from the others\n');
    expect(released).toEqual(['Trip.md']);
    expect(toSync).toEqual(['Trip.md']);
  });

  it('leaves edits of the same line to the sync, and is live again when the file is the same', async () => {
    const { note, others } = liveNote('Trip.md', 'tent\nstove, gas\n');
    notes.set('Trip.md', note);
    base = 'tent\nstove\n';
    const v = editor('tent\nstove, petrol\n');
    await settle();
    expect(v.state.doc.toString()).toBe('tent\nstove, petrol\n');
    expect(others.toString()).toBe('tent\nstove, gas\n');
    expect(toSync).toEqual(['Trip.md']);

    // The sync wrote the other version into the file, and the local version into a conflict copy.
    base = 'tent\nstove, gas\n';
    v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: base } });
    others.insert(others.length, 'live meanwhile\n');
    await settle(2_200);
    expect(v.state.doc.toString()).toBe('tent\nstove, gas\nlive meanwhile\n');
    type(v, 0, '# ');
    expect(others.toString()).toBe('# tent\nstove, gas\nlive meanwhile\n');
    expect(toSync).toEqual(['Trip.md']);
  });

  it('makes a read-only note not editable, and then editable again', async () => {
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

  it('follows the file when the editor shows a different note', async () => {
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

  it('after a lost connection, binds a new note and adds the text that the user typed at that time', async () => {
    const { note, others } = liveNote('Trip.md', 'one\ntwo\n');
    notes.set('Trip.md', note);
    const v = editor('one\ntwo\n');
    await settle();
    note.ended = 'offline';
    note.changed();
    type(v, 0, 'typed offline\n');
    expect(others.toString()).toBe('one\ntwo\n');

    // The service made the note again, and a different user typed in it.
    const fresh = liveNote('Trip.md', 'one\ntwo\nlive meanwhile\n');
    notes.set('Trip.md', fresh.note);
    await settle(2_200);
    expect(v.state.doc.toString()).toBe('typed offline\none\ntwo\nlive meanwhile\n');
    expect(fresh.others.toString()).toBe('typed offline\none\ntwo\nlive meanwhile\n');
    expect(others.toString()).toBe('one\ntwo\n');
  });

  it('binds again immediately when the app is active again, and does not wait for the retry', async () => {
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

  it('draws the cursors of the others and does not put their names into the text', async () => {
    const { note, others } = liveNote('Trip.md', 'Therme\n');
    notes.set('Trip.md', note);
    const v = editor('Therme\n');
    await settle();
    // Bob, on a different device, with his cursor at the end of the word.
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
    // The name is CSS generated content. It is not text that a keyboard or CodeMirror can read into the note.
    expect(caret?.textContent).toBe('');
    expect(v.contentDOM.textContent).not.toContain('bob');

    type(v, 6, ' Bad');
    expect(others.toString()).toBe('Therme Bad\n');
    bob.destroy();
  });

  it('does not use a color that is not a hex color in the cursor of another user', async () => {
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

  it('sends its own cursor to the others while it has the focus', async () => {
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

  it('stops the live state of a renamed note immediately, and does not wait for an editor update', async () => {
    const old = liveNote('Draft.md', 'typed\n');
    const renamed = liveNote('Final.md', '');
    notes.set('Draft.md', old.note);
    notes.set('Final.md', renamed.note);
    file = 'Draft.md';
    const v = editor('typed\n');
    await settle();
    // Obsidian renames the file. The editor shows the same text, and there is no transaction.
    file = 'Final.md';
    for (const listener of [...renamers]) listener('Draft.md');
    await settle();
    expect(released).toEqual(['Draft.md']);
    expect(remembered).toEqual([['Draft.md', 'typed\n']]);
    // Live with the new name, with the text added.
    expect(renamed.others.toString()).toBe('typed\n');
    type(v, v.state.doc.length, 'more\n');
    expect(renamed.others.toString()).toBe('typed\nmore\n');
    expect(old.others.toString()).toBe('typed\n');
  });

  it('keeps a renamed note live until the service has the last edits, and then records them as the base', async () => {
    const old = liveNote('Draft.md', 'typed\n');
    notes.set('Draft.md', old.note);
    file = 'Draft.md';
    const v = editor('typed\n');
    await settle();
    type(v, 6, 'last words\n');
    old.note.track(false);
    file = 'Final.md';
    for (const listener of [...renamers]) listener('Draft.md');
    await settle();
    expect(released).toEqual([]);
    expect(remembered).toEqual([]);

    // A different user types before the answer. That text is not from this device.
    old.others.insert(0, 'theirs\n');
    old.note.track(true);
    await settle();
    expect(released).toEqual(['Draft.md']);
    expect(remembered).toEqual([['Draft.md', 'typed\nlast words\n']]);
  });

  it('records only the confirmed text when the connection ends before the answer', async () => {
    const old = liveNote('Draft.md', 'typed\n');
    notes.set('Draft.md', old.note);
    file = 'Draft.md';
    const v = editor('typed\n');
    await settle();
    type(v, 6, 'last words\n');
    old.note.track(false);
    file = 'Final.md';
    for (const listener of [...renamers]) listener('Draft.md');
    await settle();
    old.note.ended = 'offline';
    old.note.stopWaiting();
    await settle();
    expect(remembered).toEqual([['Draft.md', 'typed\n']]);
  });
});
